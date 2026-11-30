const categories = [
    { id: 'all', name: 'All' },
    { id: 1, name: 'Pasta' },
    { id: 2, name: 'Chicken Wings' },
    { id: 3, name: 'Rice Meals' }
];

const menuItems = [
    { id: 101, categoryId: 1, name: "Classic Italian Spaghetti", price: 119.00, desc: "Classic spaghetti with rich tomato sauce" },
    { id: 103, categoryId: 1, name: "Creamy Carbonara", price: 129.00, desc: "Fettuccine in creamy bacon sauce" },
    { id: 201, categoryId: 2, name: "CW Solo 4pcs", price: 108.00, desc: "4 crispy chicken wings", hasFlavors: true }
];

const wingFlavors = ["Yangnyeom", "Garlic Parmesan", "Cheese", "Buffalo"];

let selectedCategory = 'all';
let searchQuery = '';
let activeCart = [];
let activeModalItem = null;
let selectedModalFlavors = [];

window.addEventListener('DOMContentLoaded', () => {
    const session = localStorage.getItem('mrHungryUserSession');
    if (session) {
        const currentUser = JSON.parse(session);
        document.getElementById('pos-header-username').textContent = currentUser.username || 'Guest User';
    }
    renderCategoryTabs();
    renderMenuGrid();
    renderCart();
});

function renderCategoryTabs() {
    const container = document.getElementById('categories-container');
    container.innerHTML = categories.map(cat => `
        <button onclick="selectCategory('${cat.id}')" class="px-4 py-2 text-xs font-bold rounded-xl ${selectedCategory === cat.id ? 'bg-amber-600 text-white' : 'bg-stone-800 text-stone-300'}">
            ${cat.name}
        </button>
    `).join('');
}

function selectCategory(catId) {
    selectedCategory = catId === 'all' ? 'all' : parseInt(catId);
    renderCategoryTabs();
    renderMenuGrid();
}

function filterMenuItems() {
    searchQuery = document.getElementById('search-input').value.toLowerCase().trim();
    renderMenuGrid();
}

function renderMenuGrid() {
    const grid = document.getElementById('menu-grid');
    const filtered = menuItems.filter(item => {
        const matchesCat = selectedCategory === 'all' || item.categoryId === selectedCategory;
        const matchesSearch = item.name.toLowerCase().includes(searchQuery);
        return matchesCat && matchesSearch;
    });

    grid.innerHTML = filtered.map(item => `
        <div class="rounded-2xl p-4 flex flex-col justify-between border border-amber-500/20 bg-stone-900">
            <div>
                <span class="text-amber-400 font-extrabold text-base">₱${item.price.toFixed(2)}</span>
                <h3 class="font-bold text-stone-100 text-sm mt-1">${item.name}</h3>
                <p class="text-stone-400 text-xs mb-4">${item.desc}</p>
            </div>
            <button onclick="handleAddToCartClick(${item.id})" class="w-full py-2 bg-amber-600 text-white text-xs font-bold rounded-xl">
                Add to Order
            </button>
        </div>
    `).join('');
}

function handleAddToCartClick(itemId) {
    const item = menuItems.find(m => m.id === itemId);
    if (!item) return;

    if (item.hasFlavors) {
        openModifierModal(item);
    } else {
        addItemToCart(item, []);
    }
}

function openModifierModal(item) {
    activeModalItem = item;
    selectedModalFlavors = [];
    document.getElementById('modal-item-name').innerText = item.name;
    document.getElementById('modal-item-price').innerText = `₱${item.price.toFixed(2)}`;

    const container = document.getElementById('modal-options-container');
    container.innerHTML = wingFlavors.map(f => `
        <label class="flex items-center justify-between p-3 border border-amber-500/20 rounded-xl cursor-pointer">
            <span class="text-xs font-bold text-stone-300">${f}</span>
            <input type="checkbox" onclick="toggleFlavor('${f}')" class="accent-amber-500">
        </label>
    `).join('');

    document.getElementById('modifier-modal').classList.remove('hidden');
}

function toggleFlavor(flavor) {
    const idx = selectedModalFlavors.indexOf(flavor);
    if (idx > -1) selectedModalFlavors.splice(idx, 1);
    else selectedModalFlavors.push(flavor);
}

function confirmModifierAdd() {
    if (!activeModalItem) return;
    addItemToCart(activeModalItem, [...selectedModalFlavors]);
    document.getElementById('modifier-modal').classList.add('hidden');
}

function addItemToCart(item, flavors = []) {
    activeCart.push({ ...item, cartItemId: Date.now(), flavors, quantity: 1 });
    renderCart();
}

function renderCart() {
    const container = document.getElementById('cart-items-list');
    const footer = document.getElementById('cart-summary-footer');

    if (activeCart.length === 0) {
        container.innerHTML = '<p class="text-xs text-stone-400 text-center py-6">Your cart is empty.</p>';
        footer.classList.add('hidden');
        return;
    }

    footer.classList.remove('hidden');
    container.innerHTML = activeCart.map(item => `
        <div class="py-2 flex justify-between items-center text-xs text-stone-200">
            <div>
                <p class="font-bold">${item.name}</p>
                <p class="text-amber-400">₱${item.price.toFixed(2)}</p>
            </div>
            <button onclick="removeItem(${item.cartItemId})" class="text-red-400"><i class="fa-solid fa-trash"></i></button>
        </div>
    `).join('');

    const subtotal = activeCart.reduce((sum, item) => sum + item.price, 0);
    document.getElementById('summary-total').innerText = `₱${subtotal.toFixed(2)}`;
}

function removeItem(cartItemId) {
    activeCart = activeCart.filter(i => i.cartItemId !== cartItemId);
    renderCart();
}

function openCheckoutModal() {
    const receiptItemsList = document.getElementById('receipt-items-list');
    receiptItemsList.innerHTML = activeCart.map(i => `
        <div class="flex justify-between border-b border-amber-500/20 pb-1">
            <span>${i.name}</span>
            <span class="font-bold">₱${i.price.toFixed(2)}</span>
        </div>
    `).join('');
    document.getElementById('checkout-modal').classList.remove('hidden');
}

function closeCheckoutModal() {
    document.getElementById('checkout-modal').classList.add('hidden');
}