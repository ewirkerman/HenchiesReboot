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

        page.window.HenchiesLocalSession.setSession('Player One', true);

        expect(page.getLastCookieAssignment()).toContain('Max-Age=2592000');
        expect(page.window.HenchiesLocalSession.getUser()).toBe('Player One');
        expect(page.document.cookie).not.toContain('password');
    });

    test('unchecked remember me creates a browser-session cookie', () => {
        const page = loadSessionPage('/login.html');

        page.window.HenchiesLocalSession.setSession('Guest', false);

        expect(page.getLastCookieAssignment()).not.toContain('Max-Age');
        expect(page.getLastCookieAssignment()).not.toContain('Expires=');
        expect(page.window.HenchiesLocalSession.getUser()).toBe('Guest');
    });

    test('unauthenticated studio routes retain their destination when redirected to login', () => {
        const page = loadSessionPage('/studios/creator.html?tab=cards#draft');

        expect(page.redirects).toHaveLength(1);
        const redirect = new URL(page.redirects[0]);
        expect(redirect.pathname).toBe('/login.html');
        expect(redirect.searchParams.get('returnTo')).toBe('/studios/creator.html?tab=cards#draft');
        expect(page.document.documentElement.style.visibility).toBeUndefined();
    });

    test('login return paths cannot redirect off-site or loop back to the login page', () => {
        const external = loadSessionPage('/login.html?returnTo=https%3A%2F%2Fevil.test');
        const loginLoop = loadSessionPage('/login.html?returnTo=%2Flogin.html');

        expect(external.window.HenchiesLocalSession.getReturnPath()).toBeNull();
        expect(loginLoop.window.HenchiesLocalSession.getReturnPath()).toBeNull();
    });

    test('forced Google sign-in stays on the login page when a local session exists', () => {
        const cookieValue = encodeURIComponent(JSON.stringify({ username: 'Player One' }));
        const page = loadSessionPage(
            '/login.html?googleSignIn=1&returnTo=%2Fprofile.html',
            `henchies_local_session=${cookieValue}`
        );

        expect(page.redirects).toHaveLength(0);
        expect(page.window.HenchiesLocalSession.getUser()).toBe('Player One');
    });
});
