let currentUser = null;

window.addEventListener('DOMContentLoaded', () => {
    const session = localStorage.getItem('mrHungryUserSession');
    if (session) {
        currentUser = JSON.parse(session);
        document.getElementById('user-display-name').textContent = currentUser.username || 'Guest User';
    } else {
        window.location.href = 'welcome.html';
    }
});

function showWebsitePage(page) {
    const home = document.getElementById('mh-home-content');
    const content = document.getElementById('mh-page-content');
    if (!home || !content) return;
    
    if (page === 'home') { 
        home.classList.remove('hidden'); 
        content.classList.add('hidden'); 
        return; 
    }
    home.classList.add('hidden'); 
    content.classList.remove('hidden');
    
    const titles = {
        about: 'ABOUT MR HUNGRY KITCHEN',
        menus: 'OUR MENUS',
        events: 'EVENTS',
        contact: 'CONTACT US'
    };
    document.getElementById('mh-page-title').textContent = titles[page] || titles.about;
    
    const bodies = {
        about: 'Welcome to MR HUNGRY KITCHEN — a place for satisfying favorites, comforting meals, and good moments.',
        menus: 'Browse our delicious selection of pastas, chicken wings, rice meals, and snacks.',
        events: 'Planning a birthday, celebration, or group gathering? Contact our team for arrangements.',
        contact: 'Have a question about our food or events? Reach out to us or visit our staff for assistance.'
    };
    document.getElementById('mh-page-body').innerHTML = bodies[page] || bodies.about;
}

function openReservationModal() {
    document.getElementById('reservation-modal').classList.remove('hidden');
}

function closeReservationModal() {
    document.getElementById('reservation-modal').classList.add('hidden');
}

function submitReservation(event) {
    event.preventDefault();
    const name = document.getElementById('res-name').value;
    alert(`Table reserved for ${name}!`);
    closeReservationModal();
}

function promptLogout() {
    document.getElementById('logout-confirm-modal').classList.remove('hidden');
}

function closeLogoutModal() {
    document.getElementById('logout-confirm-modal').classList.add('hidden');
}

function confirmLogoutAction() {
    localStorage.removeItem('mrHungryUserSession');
    window.location.href = 'welcome.html';
}