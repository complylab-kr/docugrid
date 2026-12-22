/**
 * DocuGrid — License.gs
 *
 * Plan gate + Polar license key validation.
 *
 *  - Free plan: 20 documents per calendar month (UTC month), counted per Google account
 *    in PropertiesService user properties.
 *  - Pro plan: a Polar "License Key" benefit. The key is validated against Polar's
 *    public customer-portal endpoint (no secret/API token needed in the add-on).
 *  - Only the license key and the Polar organization id ever leave the user's Google
 *    account; document contents are never sent anywhere.
 *
 * Pure functions live in DocuGridLicense (unit-testable). The thin Apps Script wrappers
 * that touch PropertiesService / UrlFetchApp live in dgLicense* helpers at the bottom
 * and in Code.gs.
 */
var DocuGridLicense = (function () {
  var FREE_MONTHLY_LIMIT = 20;
  var REVALIDATE_MS = 7 * 24 * 60 * 60 * 1000; // re-check a Pro key weekly
  var VALIDATE_URL = 'https://api.polar.sh/v1/customer-portal/license-keys/validate';
  var ACTIVATE_URL = 'https://api.polar.sh/v1/customer-portal/license-keys/activate';
  var PORTAL_URL = 'https://polar.sh/';

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /** Billing month key, e.g. '2026-12' (UTC, deterministic across time zones). */
  function monthKey(date) {
    var d = date instanceof Date ? date : new Date(date || Date.now());
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1);
  }

  function parseTime(v) {
    if (!v) return null;
    var t = Date.parse(v);
    return isNaN(t) ? null : t;
  }

  /** True when the stored license grants Pro right now. */
  function isLicenseActive(license, now) {
    if (!license || !license.key) return false;
    if (license.status !== 'granted') return false;
    if (license.expiresAt) {
      var exp = parseTime(license.expiresAt);
      if (exp !== null && exp <= now.getTime()) return false;
    }
    return true;
  }

  /**
   * state = { now: Date, used: Number, limit?: Number, license: {key,status,expiresAt} | null }
   * -> { allowed, plan: 'free'|'pro', remaining, used, limit, reason }
   */
  function evaluateGate(state) {
    state = state || {};
    var now = state.now instanceof Date ? state.now : new Date(state.now || Date.now());
    var limit = typeof state.limit === 'number' ? state.limit : FREE_MONTHLY_LIMIT;
    var used = Number(state.used || 0);
    if (!isFinite(used) || used < 0) used = 0;

    if (isLicenseActive(state.license, now)) {
      return { allowed: true, plan: 'pro', remaining: null, used: used, limit: limit, reason: '' };
    }
    var remaining = Math.max(0, limit - used);
    var allowed = remaining > 0;
    return {
      allowed: allowed,
      plan: 'free',
      remaining: remaining,
      used: used,
      limit: limit,
      reason: allowed ? '' : 'limit_reached'
    };
  }

  function shouldRevalidate(license, now) {
    if (!license || !license.key) return false;
    var nowMs = (now instanceof Date ? now : new Date(now || Date.now())).getTime();
    var checked = parseTime(license.checkedAt);
    if (checked === null) return true;
    return (nowMs - checked) >= REVALIDATE_MS;
  }

  function buildValidatePayload(key, organizationId) {
    return JSON.stringify({
      key: String(key == null ? '' : key).replace(/^\s+|\s+$/g, ''),
      organization_id: String(organizationId == null ? '' : organizationId).replace(/^\s+|\s+$/g, '')
    });
  }

  function buildActivatePayload(key, organizationId, label) {
    return JSON.stringify({
      key: String(key == null ? '' : key).replace(/^\s+|\s+$/g, ''),
      organization_id: String(organizationId == null ? '' : organizationId).replace(/^\s+|\s+$/g, ''),
      label: String(label || 'DocuGrid').slice(0, 50),
      meta: {}
    });
  }

  /**
   * Interpret Polar's POST /v1/customer-portal/license-keys/validate response.
   * 200 -> {status: 'granted'|'revoked'|'disabled'|...}
   * 404/422/400 -> invalid key; anything else -> transient error (keep cached Pro state).
   */
  function parseValidationResponse(responseCode, bodyText) {
    var out = { ok: false, status: 'error', message: '', expiresAt: null, limitActivations: null, validations: null };
    if (responseCode === 404 || responseCode === 422 || responseCode === 400) {
      out.status = 'invalid';
      out.message = 'This license key was not recognised. Check the key and try again.';
      return out;
    }
    if (responseCode !== 200) {
      out.status = 'error';
      out.message = 'The license server answered HTTP ' + responseCode + '. Please try again in a moment.';
      return out;
    }
    var data = null;
    try { data = JSON.parse(String(bodyText || '')); } catch (e) { data = null; }
    if (!data || typeof data !== 'object' || !data.status) {
      out.status = 'error';
      out.message = 'Unexpected response from the license server.';
      return out;
    }
    out.status = String(data.status);
    out.expiresAt = data.expires_at || data.expiresAt || null;
    out.limitActivations = data.limit_activations != null ? data.limit_activations : null;
    out.validations = data.validations != null ? data.validations : null;
    if (out.status === 'granted') {
      out.ok = true;
      out.message = 'License active.';
    } else if (out.status === 'revoked') {
      out.message = 'This license key was revoked (subscription ended or refunded).';
    } else if (out.status === 'disabled') {
      out.message = 'This license key has been disabled.';
    } else {
      out.message = 'License status: ' + out.status;
    }
    return out;
  }

  function maskKey(key) {
    var s = String(key == null ? '' : key);
    if (!s) return '';
    if (s.length <= 8) return s.charAt(0) + '\u2022\u2022\u2022';
    return s.slice(0, 4) + '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' + s.slice(-4);
  }

  function portalUrlFor(organizationId) {
    return organizationId ? PORTAL_URL + organizationId + '/portal' : '';
  }

  return {
    FREE_MONTHLY_LIMIT: FREE_MONTHLY_LIMIT,
    REVALIDATE_MS: REVALIDATE_MS,
    VALIDATE_URL: VALIDATE_URL,
    ACTIVATE_URL: ACTIVATE_URL,
    monthKey: monthKey,
    isLicenseActive: isLicenseActive,
    evaluateGate: evaluateGate,
    shouldRevalidate: shouldRevalidate,
    buildValidatePayload: buildValidatePayload,
    buildActivatePayload: buildActivatePayload,
    parseValidationResponse: parseValidationResponse,
    maskKey: maskKey,
    portalUrlFor: portalUrlFor
  };
})();
