const form = document.getElementById('local-login-form');
const usernameInput = document.getElementById('local-username');
const passwordInput = document.getElementById('local-password');
const rememberInput = document.getElementById('remember-me');
const errorMessage = document.getElementById('login-error');

form.addEventListener('submit', event => {
    event.preventDefault();
    errorMessage.textContent = '';

    const username = usernameInput.value.trim();
    const password = passwordInput.value;

    if (!username || !password) {
        errorMessage.textContent = 'Enter a username and password to continue.';
        return;
    }

    window.HenchiesLocalSession.setSession(username, rememberInput.checked);

    if (!window.HenchiesLocalSession.getUser()) {
        errorMessage.textContent = 'Could not create a browser session. Check your cookie settings.';
        return;
    }

    window.location.replace(
        window.HenchiesLocalSession.getReturnPath() ||
        window.HenchiesLocalSession.defaultAppPath()
    );
});
