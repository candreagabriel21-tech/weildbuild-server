// WeildBuild server, platform-wide constants.

export const APP_NAME = "WeildBuild";
export const MAX_SESSIONS_PER_USER = 5;
export const MAX_PLAYERS_PER_ROOM = 10;
export const MAX_PLAYERS_LIMIT = 50;
/** Largest accepted studioState, as JSON characters, before compression. */
export const WORLD_MAX_JSON_CHARS = 8_000_000;
/** Largest accepted thumbnail data URL. */
export const THUMBNAIL_MAX_CHARS = 300_000;
export const DESCRIPTION_MAX = 200;
export const GAME_NAME_MAX = 50;
export const CHAT_MESSAGE_MAX = 200;
/** How long a room stays alive after its last player leaves (let re-joins land in the same room). */
export const ROOM_EMPTY_GRACE_MS = 20_000;
/** Server settings row id. */
export const SETTINGS_ROW_ID = "global";
