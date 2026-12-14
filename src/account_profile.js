import '../components/main_nav.js';
import {
    fetchAccountProfile,
    getFirebaseCurrentUser,
    saveAccountProfile
} from './firebase.js';

const authRequired = document.getElementById('profile-auth-required');
const loading = document.getElementById('profile-loading');
const profileContent = document.getElementById('profile-content');
const profileForm = document.getElementById('profile-form');
const emailLabel = document.getElementById('profile-email');
const usernameInput = document.getElementById('profile-username');
const rememberInput = document.getElementById('profile-remember-me');
const errorMessage = document.getElementById('profile-error');
const saveButton = document.getElementById('profile-save');
const query = new URLSearchParams(window.location.search);

rememberInput.checked = query.get('rememberMe') === 'true';

function showProfileError(message) {
    errorMessage.textContent = message;
}

async function loadProfile() {
    let user;
    try {
        user = await getFirebaseCurrentUser();
    } catch (error) {
        console.error('Could not resolve Firebase Authentication state:', error);
        loading.textContent = 'Could not verify your account. Retry in a moment or return to sign in.';
        return;
    }

    loading.classList.add('hidden');
    if (!user || user.isAnonymous) {
        profileContent.classList.add('hidden');
        authRequired.classList.remove('hidden');
        return;
    }

    authRequired.classList.add('hidden');
    profileContent.classList.remove('hidden');
    emailLabel.textContent = user.email || 'Google account';
    try {
        const profile = await fetchAccountProfile();
        usernameInput.value = profile?.username || '';
    } catch (error) {
        console.error('Could not load player profile:', error);
        showProfileError('Could not load your profile. Check your connection and try again.');
    }
}

loadProfile();

document.getElementById('profile-return-to-login').addEventListener('click', () => {
    const loginUrl = new URL('login.html', window.location.href);
    loginUrl.searchParams.set('googleSignIn', '1');
    loginUrl.searchParams.set('returnTo', '/profile.html');
    window.location.replace(loginUrl.href);
});

profileForm.addEventListener('submit', async event => {
    event.preventDefault();
    showProfileError('');
    saveButton.disabled = true;

    try {
        const profile = await saveAccountProfile(usernameInput.value);
        window.HenchiesLocalSession.setSession(profile.username, rememberInput.checked);
        window.location.replace(
            window.HenchiesLocalSession.getReturnPath() ||
            window.HenchiesLocalSession.defaultAppPath()
        );
    } catch (error) {
        console.error('Could not save player profile:', error);
        if (error.code === 'profile/username-taken') {
            showProfileError('That username is already in use. Try another one.');
        } else if (error.code === 'profile/invalid-username') {
            showProfileError('Use 3-20 letters, numbers, or underscores.');
        } else if (error.code === 'profile/changed-concurrently') {
            showProfileError('Your profile changed in another session. Reload the page and try again.');
        } else {
            showProfileError('Could not save your profile. Check your connection and try again.');
        }
    } finally {
        saveButton.disabled = false;
    }
});
