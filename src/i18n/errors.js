// Error kind (from github.js / gemini.js / repo.js) -> i18n key under "errors.*".
export const ERROR_KINDS = ['daily_quota', 'auth', 'repomissing', 'notfound', 'ratelimit', 'server', 'network', 'region', 'bad_request', 'quota', 'busy', 'timeout', 'no_image', 'bad_response', 'unsupported_image', 'image_unavailable', 'missing_local']
export const errorKey = kind => `errors.${ERROR_KINDS.includes(kind) ? kind : 'other'}`
