function togglePasswordVisibility(inputId, btn) {
    const input = document.getElementById(inputId);
    const icon = btn.querySelector('i');
    if (input.type === 'password') {
        input.type = 'text';
        icon.className = 'fa-regular fa-eye text-xs text-amber-400';
    } else {
        input.type = 'password';
        icon.className = 'fa-regular fa-eye-slash text-xs text-stone-400';
    }
}

function handleLogin(event) {
    event.preventDefault();
    const usernameInput = document.getElementById('login-username').value.trim();
    const currentUser = { username: usernameInput || 'Valued Customer', loggedAt: new Date().toISOString() };
    localStorage.setItem('mrHungryUserSession', JSON.stringify(currentUser));
    window.location.href = 'homepage.html';
}