"""Package-wide UI owner for skin preferences and runtime state."""

import asyncio
import logging
from copy import deepcopy
from dataclasses import replace
from threading import RLock
from time import monotonic
from typing import Literal

from kohakuterrarium.api.ext import UICallContext
from kohakuterrarium.modules.ui_owner import (
    OwnerArgumentError,
    OwnerForbiddenError,
    UIOwnerMixin,
)

from .models import (
    DEFAULT_INTRO_PREFERENCES,
    ActiveSkinState,
    OwnerState,
    filename,
    nullable_skin_id,
    object_fields,
    parse_background,
    parse_intro_preferences,
    require_bool,
    require_choice,
    require_fields,
    require_skin_id,
)
from .storage import (
    CUSTOM_INTROS_HINT,
    CUSTOM_SKINS_HINT,
    IntroPack,
    SkinPack,
    StorageScope,
    commit_skin,
    decode_upload,
    delete_intro,
    delete_skin,
    find_intro,
    find_skin,
    list_intros,
    list_skins,
    load_active_payload,
    load_preferences,
    remove_wallpaper,
    save_preferences,
    stage_skin,
    storage_scope,
    upload_wallpaper,
)

_LOG = logging.getLogger(__name__)
_SKIN_UPLOAD_FORMATS: tuple[Literal["zip", "css"], ...] = ("zip", "css")
STATE_LOCK = RLock()
# StorageScope is frozen: its directories distinguish users, anonymous access and shared-write authority.
_STATE_CACHE: dict[StorageScope, tuple[float, OwnerState]] = {}
_STATE_TTL = 2.0
_Catalog = tuple[dict[str, SkinPack], dict[str, IntroPack]]
_CATALOG: dict[StorageScope, _Catalog] = {}


def _active_state(pack: SkinPack | None) -> ActiveSkinState | None:
    if pack is None:
        return None
    try:
        return load_active_payload(pack).to_state()
    except (OwnerArgumentError, OSError) as exc:
        _LOG.warning("Could not load active skin %s: %s", pack.manifest.id, exc)
        return None


def _scope(context: UICallContext | None) -> StorageScope:
    if context is None:
        return storage_scope(False, None, False)
    return storage_scope(context.multi_user, context.user_id, context.is_admin)


def invalidate_state_cache(scope: StorageScope | None) -> None:
    with STATE_LOCK:
        for key in set(_CATALOG) | set(_STATE_CACHE):
            if scope is None or (key.user_dir == scope.user_dir and key.shared_skins == scope.shared_skins):
                _STATE_CACHE.pop(key, None)
                _CATALOG.pop(key, None)


def pack_catalog(scope: StorageScope) -> _Catalog:
    with STATE_LOCK:
        if scope not in _CATALOG:
            if len(_CATALOG) >= 64:
                _CATALOG.pop(next(iter(_CATALOG)))
            _CATALOG[scope] = list_skins(scope), list_intros(scope)
        return _CATALOG[scope]


def _scan_state(scope: StorageScope) -> OwnerState:
    preferences = load_preferences(scope)
    skins, intros = pack_catalog(scope)
    intro_id = preferences.intro.active_intro_id
    intro = intros.get(intro_id) if preferences.intro.enabled and intro_id is not None else None
    active = None
    if preferences.skin_enabled and preferences.active_skin_id is not None:
        active = skins.get(preferences.active_skin_id)
    return {
        "preferences": preferences.to_state(),
        "skins": [pack.manifest.to_state() for pack in skins.values()],
        "active_skin_payload": _active_state(active),
        "custom_skins_rel_hint": CUSTOM_SKINS_HINT,
        "intros": [pack.manifest.to_state() for pack in intros.values()],
        "active_intro_payload": intro.manifest.to_state() if intro is not None else None,
        "custom_intros_rel_hint": CUSTOM_INTROS_HINT,
    }


def _cached_state(scope: StorageScope) -> OwnerState:
    with STATE_LOCK:
        entry = _STATE_CACHE.get(scope)
        if entry is None or monotonic() >= entry[0]:
            snapshot = _scan_state(scope)
            entry = (monotonic() + _STATE_TTL, snapshot)
            if scope not in _STATE_CACHE and len(_STATE_CACHE) >= 64:
                del _STATE_CACHE[next(iter(_STATE_CACHE))]
            _STATE_CACHE[scope] = entry
    return deepcopy(entry[1])


class PackageUI(UIOwnerMixin):
    """Synchronize owner actions and publish updates to the calling user."""

    async def ui_state(self, context: UICallContext | None = None) -> OwnerState:
        return await asyncio.to_thread(lambda: _cached_state(_scope(context)))

    def _apply_and_read(self, action: str, args: dict[str, object], context: UICallContext | None) -> OwnerState:
        scope = _scope(context)
        if scope.user_dir is None:
            raise OwnerForbiddenError("Sign in to change skin preferences")
        args = object_fields(args, "args")
        if action == "install_custom_skin":
            require_fields(args, ("format", "filename", "content_base64", "activate"))
            upload_format: Literal["zip", "css"] = require_choice(args.get("format"), _SKIN_UPLOAD_FORMATS, "format")
            upload_name = filename(args.get("filename"), "filename")
            activate = require_bool(args.get("activate"), "activate")
            content = decode_upload(args.get("content_base64"))
            with stage_skin(scope, upload_format, upload_name, content) as staged, STATE_LOCK:
                pack = commit_skin(scope, staged)
                if activate:
                    try:
                        preferences = load_preferences(scope)
                        save_preferences(scope, replace(preferences, skin_enabled=True, active_skin_id=pack.manifest.id))
                    except (OwnerArgumentError, OwnerForbiddenError, OSError):
                        pack.directory.rename(staged.directory)
                        raise
                invalidate_state_cache(None if scope.writable_skins == scope.shared_skins else scope)
            return _cached_state(scope)
        shared = action in ("rescan_skins", "rescan_intros")
        with STATE_LOCK:
            try:
                self._apply_action(scope, action, args)
            finally:
                # A pack write may have succeeded even if a subsequent preference update failed.
                if action in ('delete_custom_skin', 'delete_custom_intro', 'rescan_skins', 'rescan_intros'):
                    invalidate_state_cache(None if shared else scope)
                else:
                    for key in tuple(_STATE_CACHE):
                        if key.user_dir == scope.user_dir:
                            del _STATE_CACHE[key]
            return _cached_state(scope)

    async def ui_call(
        self, action: str, args: dict[str, object], context: UICallContext | None = None
    ) -> OwnerState:
        state = await asyncio.to_thread(self._apply_and_read, action, args, context)
        user_id = context.user_id if context is not None and context.multi_user else None
        self.ui_emit("state", state, user_id=user_id)
        return state

    def _apply_action(self, scope: StorageScope, action: str, args: dict[str, object]) -> None:
        preferences = load_preferences(scope)
        background = preferences.background
        if action == "set_skin":
            require_fields(args, ("skin_enabled", "active_skin_id"))
            enabled = require_bool(args.get("skin_enabled"), "skin_enabled")
            if "active_skin_id" not in args:
                raise OwnerArgumentError("active_skin_id must be a skin id or null")
            skin_id = nullable_skin_id(args["active_skin_id"], "active_skin_id")
            if enabled and skin_id is not None:
                pack = find_skin(scope, skin_id)
                if pack is None:
                    raise OwnerArgumentError(f"Unknown skin: {skin_id!r}")
                load_active_payload(pack)
            save_preferences(scope, replace(preferences, skin_enabled=enabled, active_skin_id=skin_id))
        elif action == "set_background":
            updated = parse_background(args, background, False)
            replacing_upload = 'custom_url' in args and bool(updated.custom_url) and bool(background.uploaded_file)
            if replacing_upload:
                updated = replace(updated, uploaded_file='')
            save_preferences(scope, replace(preferences, background=updated))
            if replacing_upload:
                remove_wallpaper(scope, background.uploaded_file)
        elif action == "rescan_skins":
            require_fields(args, ())
        elif action == "delete_custom_skin":
            require_fields(args, ("skin_id",))
            skin_id = require_skin_id(args.get("skin_id"), "skin_id")
            if scope.writable_skins == scope.shared_skins:
                pack = find_skin(scope, skin_id)
                if pack is not None and pack.directory.parent == scope.shared_skins:
                    invalidate_state_cache(None)
            delete_skin(scope, skin_id)
            if preferences.active_skin_id == skin_id:
                save_preferences(scope, replace(preferences, skin_enabled=False, active_skin_id=None))
        elif action == "upload_wallpaper":
            require_fields(args, ("filename", "content_base64"))
            upload_name = filename(args.get("filename"), "filename")
            saved_name = upload_wallpaper(scope, upload_name, decode_upload(args.get("content_base64")))
            try:
                updated = replace(background, mode="custom", uploaded_file=saved_name)
                save_preferences(scope, replace(preferences, background=updated))
            except OSError:
                remove_wallpaper(scope, saved_name)
                raise
            remove_wallpaper(scope, background.uploaded_file)
        elif action == "clear_wallpaper":
            require_fields(args, ())
            updated = replace(
                background,
                mode="skin" if background.mode == "custom" else background.mode,
                uploaded_file="",
                custom_url="",
            )
            save_preferences(scope, replace(preferences, background=updated))
            remove_wallpaper(scope, background.uploaded_file)
        elif action == "set_intro":
            intro = parse_intro_preferences(args, preferences.intro)
            if intro.enabled and intro.active_intro_id is not None and find_intro(scope, intro.active_intro_id) is None:
                raise OwnerArgumentError(f"Unknown intro: {intro.active_intro_id!r}")
            save_preferences(scope, replace(preferences, intro=intro))
        elif action == "rescan_intros":
            require_fields(args, ())
        elif action == "delete_custom_intro":
            require_fields(args, ("intro_id",))
            intro_id = require_skin_id(args.get("intro_id"), "intro_id")
            if scope.writable_intros == scope.shared_intros:
                intro_pack = find_intro(scope, intro_id)
                if intro_pack is not None and intro_pack.directory.parent == scope.shared_intros:
                    invalidate_state_cache(None)
            delete_intro(scope, intro_id)
            if preferences.intro.active_intro_id == intro_id:
                intro = replace(
                    preferences.intro, enabled=False, active_intro_id=DEFAULT_INTRO_PREFERENCES.active_intro_id
                )
                save_preferences(scope, replace(preferences, intro=intro))
        else:
            raise OwnerArgumentError(f"Unknown action: {action!r}")

    def close(self) -> None:
        invalidate_state_cache(None)

    async def aclose(self) -> None:
        await asyncio.to_thread(self.close)
