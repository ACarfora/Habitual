// Token checks. Every path fails closed: a secret that is unset or too short
// never matches anything.

const MIN_SECRET_LENGTH = 32;

async function sha256(text) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
}

// Returns 'ok', 'denied', or 'not_configured'.
export async function checkToken(request, secret) {
    const expected = typeof secret === 'string' ? secret.trim() : '';
    if (expected.length < MIN_SECRET_LENGTH) return 'not_configured';

    const given = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
    // Hashing first gives both sides the same length, which timingSafeEqual needs.
    const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
    return crypto.subtle.timingSafeEqual(a, b) ? 'ok' : 'denied';
}

// Counts a failed attempt. Returns true once this address has failed too often.
export async function tooManyFailures(request, env) {
    const key = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.AUTH_FAILURES.limit({ key });
    return !success;
}
