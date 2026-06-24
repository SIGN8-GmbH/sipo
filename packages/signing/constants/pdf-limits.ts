/** Hex character count for the CMS /Contents placeholder (32KB capacity). */
export const SIGNATURE_PLACEHOLDER_HEX_SIZE = 65536;

/** Maximum number of additional signers whose widgets can be pre-allocated. */
export const MAX_ADDITIONAL_SIGNERS = 50;

/** Maximum signature fields per signer for pre-allocation. */
export const MAX_FIELDS_PER_SIGNER = 20;

/** Maximum PDF object number (ISO 32000-1 allows up to 8,388,607). */
export const MAX_PDF_OBJECT_NUMBER = 8_388_607;

/** Backward scan distance (bytes) when searching for an object header. */
export const PDF_OBJECT_SEARCH_DISTANCE = 500;

/** Maximum number of pre-allocated widget indices to search. */
export const MAX_WIDGET_SEARCH_INDEX = 20;

/** Scale factor for rendering signature appearance images (4x = ~288 DPI). */
export const WIDGET_APPEARANCE_RENDER_SCALE = 4;

/** Pending signature expiration time in milliseconds (10 minutes). */
export const SIGN8_PENDING_EXPIRY_MS = 10 * 60 * 1000;
