function continueAsGuest() {
    const currentUser = { username: 'Guest Customer', isGuest: true };
    localStorage.setItem('mrHungryUserSession', JSON.stringify(currentUser));
    window.location.href = 'homepage.html';
}

// Check session on load
window.addEventListener('DOMContentLoaded', () => {
    const session = localStorage.getItem('mrHungryUserSession');
    if (session) {
        window.location.href = 'homepage.html';
    }
});