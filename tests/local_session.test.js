import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const sessionScript = readFileSync(new URL('../src/local_session.js', import.meta.url), 'utf8');

function loadSessionPage(path, initialCookie = '') {
    const url = new URL(path, 'https://henchies.test');
    const redirects = [];
    let cookieValue = initialCookie;
    let lastCookieAssignment = '';
    const document = {
        documentElement: { style: {} }
    };
    Object.defineProperty(document, 'cookie', {
        get: () => cookieValue,
        set: value => {
            lastCookieAssignment = value;
            cookieValue = value.split(';', 1)[0];
        }
    });

    const window = {
        setTimeout: () => 1,
        location: {
            protocol: url.protocol,
            pathname: url.pathname,
            origin: url.origin,
            href: url.href,
            search: url.search,
            hash: url.hash,
            replace: destination => redirects.push(destination)
        }
    };

    runInNewContext(sessionScript, { window, document, URL, URLSearchParams });
    return { window, document, redirects, getLastCookieAssignment: () => lastCookieAssignment };
}

describe('local prototype session', () => {
    test('remember me sets a 30-day cookie without storing the password', () => {
        const page = loadSessionPage('/login.html');
        const startedAt = Date.now();

        page.window.HenchiesLocalSession.setSession('Player One', true);

        expect(page.getLastCookieAssignment()).toContain('Max-Age=2592000');
        expect(page.window.HenchiesLocalSession.getUser()).toBe('Player One');
        expect(page.document.cookie).not.toContain('password');
        const encodedValue = page.document.cookie.split('=', 2)[1];
        const session = JSON.parse(decodeURIComponent(encodedValue));
        expect(session.expiresAt).toBeGreaterThanOrEqual(startedAt + 30 * 24 * 60 * 60 * 1000);
        expect(session.expiresAt).toBeLessThanOrEqual(Date.now() + 30 * 24 * 60 * 60 * 1000);
    });

    test('unchecked remember me creates a browser-session cookie', () => {
        const page = loadSessionPage('/login.html');

        page.window.HenchiesLocalSession.setSession('Guest', false);

        expect(page.getLastCookieAssignment()).not.toContain('Max-Age');
        expect(page.getLastCookieAssignment()).not.toContain('Expires=');
        expect(page.window.HenchiesLocalSession.getUser()).toBe('Guest');
        expect(page.window.HenchiesLocalSession.getSessionExpiresAt()).toBeNull();
    });

    test('an expired remembered session is cleared', () => {
        const cookieValue = encodeURIComponent(JSON.stringify({
            username: 'Player One',
            expiresAt: Date.now() - 1
        }));
        const page = loadSessionPage(
            '/game.html',
            `henchies_local_session=${cookieValue}`
        );

        expect(page.window.HenchiesLocalSession.getUser()).toBeNull();
        expect(page.getLastCookieAssignment()).toContain('Max-Age=0');
    });

    test('the browser session cookie does not authenticate or redirect an application page', () => {
        const page = loadSessionPage('/studios/creator.html?tab=cards#draft');

        expect(page.redirects).toHaveLength(0);
        expect(page.window.HenchiesLocalSession.getUser()).toBeNull();
        expect(page.document.documentElement.style.visibility).toBeUndefined();
    });

    test('login return paths cannot redirect off-site or loop back to the login page', () => {
        const external = loadSessionPage('/login.html?returnTo=https%3A%2F%2Fevil.test');
        const loginLoop = loadSessionPage('/login.html?returnTo=%2Flogin.html');

        expect(external.window.HenchiesLocalSession.getReturnPath()).toBeNull();
        expect(loginLoop.window.HenchiesLocalSession.getReturnPath()).toBeNull();
    });

    test('forced Google sign-in stays on the login page when a local session exists', () => {
        const cookieValue = encodeURIComponent(JSON.stringify({
            username: 'Player One',
            expiresAt: null
        }));
        const page = loadSessionPage(
            '/login.html?googleSignIn=1&returnTo=%2Fprofile.html',
            `henchies_local_session=${cookieValue}`
        );

        expect(page.redirects).toHaveLength(0);
        expect(page.window.HenchiesLocalSession.getUser()).toBe('Player One');
    });
});
