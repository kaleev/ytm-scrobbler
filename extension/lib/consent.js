// The user must accept the risks shown in the popup once (again if this version changes)
// before anything runs.
export const CONSENT_VERSION = 1;
export const hasConsent = (consent) => consent?.version === CONSENT_VERSION;
