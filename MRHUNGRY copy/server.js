const express = require('express');
const mysql = require('mysql2');
const cors = require('cors');
const crypto = require('crypto');
const { EMPTY_AUDIT_HASH, calculateAuditHash, verifyAuditEntries } = require('./admin-audit');
const {
  appendMenuImageInChunks,
  parseMenuImageDataUrl,
  readLegacyMenuImageInChunks,
  readMenuImageInChunks
} = require('./menu-image');
require('dotenv').config();


const app = express();
const PORT = process.env.PORT || 5001;
const STAFF_SIGNUP_CODE = String(
 process.env.STAFF_SIGNUP_CODE ||
  (process.env.NODE_ENV === 'production' ? '' : 'MHK-STAFF-2026')
).trim();
if (process.env.NODE_ENV === 'production' && !STAFF_SIGNUP_CODE) {
 throw new Error('STAFF_SIGNUP_CODE must be configured in production.');
}


// Middleware
const allowedOrigins = String(process.env.CORS_ORIGINS || '')
 .split(',')
 .map(origin => origin.trim())
 .filter(Boolean);
if (process.env.NODE_ENV === 'production' && !allowedOrigins.length) {
 throw new Error('CORS_ORIGINS must be configured in production.');
}
app.use(allowedOrigins.length ? cors({ origin: allowedOrigins }) : cors());
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: true }));


// MySQL Database Connection Pool
const db = mysql.createPool({
 host: process.env.DB_HOST || process.env.MYSQLHOST || 'localhost',
 port: Number(process.env.DB_PORT || process.env.MYSQLPORT || 3306),
 user: process.env.DB_USER || process.env.MYSQLUSER || 'root',
 password: process.env.DB_PASSWORD !== undefined
   ? process.env.DB_PASSWORD
   : process.env.MYSQLPASSWORD || '',
 database: process.env.DB_NAME || process.env.MYSQLDATABASE || 'mr_hungry_kitchen',
 waitForConnections: true,
 connectionLimit: 10,
 queueLimit: 0
});


const promiseDb = db.promise();


const VOUCHER_TIERS = {
 50: { points: 50, discount: 100, label: '₱100 Food Voucher' },
 100: { points: 100, discount: 200, label: '₱200 Food Voucher' },
 180: { points: 180, discount: 300, label: '₱300 Food Voucher' }
};


function calculateEarnedPoints(amountPaid) {
 const numeric = Number(amountPaid || 0);
 if (Number.isNaN(numeric) || numeric < 100) return 0;
 return Math.floor(numeric / 100) * 10;
}


function generateSystemPassword(length = 12) {
 const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#%!';
 const bytes = crypto.randomBytes(length);
 let password = '';
 for (let i = 0; i < length; i++) {
   password += chars[bytes[i] % chars.length];
 }
 return password;
}


function describeXenditError(payload, secretKey) {
 const code = String(payload?.error_code || payload?.code || '').trim();
 const rawMessage = typeof payload?.message === 'string'
   ? payload.message
   : typeof payload?.error === 'string'
     ? payload.error
     : '';
 let message = rawMessage
   .replace(/[\u0000-\u001f\u007f]/g, ' ')
   .replace(/\s+/g, ' ')
   .trim();
 if (secretKey && message.includes(secretKey)) {
   message = message.split(secretKey).join('[redacted]');
 }
 message = message.slice(0, 240);
 return [code, message].filter(Boolean).join(': ');
}


// Test Database Connection & Ensure Schema Columns/Tables Exist
const databaseReady = new Promise((resolve, reject) => {
 db.getConnection(async (err, connection) => {
   if (err) {
     reject(err);
     return;
   }
   console.log('Connected to MySQL database: mr_hungry_kitchen');
   connection.release();


 try {
   const [userCols] = await promiseDb.query('SHOW COLUMNS FROM users');
   const userColNames = userCols.map(c => c.Field);
   if (!userColNames.includes('points_balance')) {
     await promiseDb.query('ALTER TABLE users ADD COLUMN points_balance INT NOT NULL DEFAULT 0');
   }
   if (!userColNames.includes('must_change_password')) {
     await promiseDb.query('ALTER TABLE users ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0 AFTER role');
   }

   const [roleColumns] = await promiseDb.query("SHOW COLUMNS FROM users LIKE 'role'");
   const roleType = String(roleColumns[0]?.Type || '').toLowerCase();
   if (!roleType.includes("'admin'")) {
     await promiseDb.query(
       "ALTER TABLE users MODIFY COLUMN role ENUM('customer','cashier','owner','admin') NOT NULL DEFAULT 'customer'"
     );
   }
   await promiseDb.query(
     "UPDATE users SET role = 'admin' WHERE role = '' AND must_change_password = 1"
   );

   const [productCols] = await promiseDb.query('SHOW COLUMNS FROM products');
   const productColNames = productCols.map(c => c.Field);
   if (!productColNames.includes('image_url')) {
     await promiseDb.query('ALTER TABLE products ADD COLUMN image_url VARCHAR(255) NULL');
   }
   if (!productColNames.includes('image_data')) {
     await promiseDb.query('ALTER TABLE products ADD COLUMN image_data MEDIUMBLOB NULL');
   }
   if (!productColNames.includes('image_mime_type')) {
     await promiseDb.query('ALTER TABLE products ADD COLUMN image_mime_type VARCHAR(32) NULL');
   }
   if (!productColNames.includes('image_size')) {
     await promiseDb.query('ALTER TABLE products ADD COLUMN image_size INT UNSIGNED NULL');
   }
   await promiseDb.query(`
     CREATE TABLE IF NOT EXISTS product_image_chunks (
       product_id INT NOT NULL,
       chunk_index INT UNSIGNED NOT NULL,
       image_chunk MEDIUMBLOB NOT NULL,
       PRIMARY KEY (product_id, chunk_index)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
   `);


   const [orderCols] = await promiseDb.query('SHOW COLUMNS FROM orders');
   const orderColNames = orderCols.map(c => c.Field);
   if (!orderColNames.includes('subtotal_amount')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN subtotal_amount DECIMAL(10,2) NULL AFTER user_id');
   }
   if (!orderColNames.includes('discount_amount')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00 AFTER subtotal_amount');
   }
   if (!orderColNames.includes('voucher_id')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN voucher_id INT NULL AFTER discount_amount');
   }
   if (!orderColNames.includes('voucher_code')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN voucher_code VARCHAR(32) NULL AFTER voucher_id');
   }
   if (!orderColNames.includes('items_json')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN items_json LONGTEXT NULL AFTER total_amount');
   }
   if (!orderColNames.includes('points_earned')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN points_earned INT NOT NULL DEFAULT 0 AFTER total_amount');
   }
   if (!orderColNames.includes('points_awarded')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN points_awarded TINYINT(1) NOT NULL DEFAULT 0 AFTER points_earned');
   }
   if (!orderColNames.includes('is_archived')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN is_archived TINYINT(1) NOT NULL DEFAULT 0 AFTER status');
   }
   if (!orderColNames.includes('payment_method')) {
     await promiseDb.query("ALTER TABLE orders ADD COLUMN payment_method VARCHAR(32) NOT NULL DEFAULT 'Cash' AFTER status");
   }
   if (!orderColNames.includes('payment_status')) {
     await promiseDb.query("ALTER TABLE orders ADD COLUMN payment_status VARCHAR(24) NOT NULL DEFAULT 'Unpaid' AFTER payment_method");
   }
   if (!orderColNames.includes('xendit_session_id')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN xendit_session_id VARCHAR(64) NULL AFTER payment_status');
   }
   if (!orderColNames.includes('xendit_invoice_id')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN xendit_invoice_id VARCHAR(64) NULL AFTER xendit_session_id');
   }
   if (!orderColNames.includes('xendit_reference_id')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN xendit_reference_id VARCHAR(64) NULL AFTER xendit_invoice_id');
   }
   if (!orderColNames.includes('xendit_payment_id')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN xendit_payment_id VARCHAR(64) NULL AFTER xendit_reference_id');
   }
   if (!orderColNames.includes('qr_scanned')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN qr_scanned TINYINT(1) NOT NULL DEFAULT 0 AFTER qr_code_hash');
   }
   if (!orderColNames.includes('qr_scanned_at')) {
     await promiseDb.query('ALTER TABLE orders ADD COLUMN qr_scanned_at DATETIME NULL AFTER qr_scanned');
   }


   await promiseDb.query(`
     CREATE TABLE IF NOT EXISTS customer_vouchers (
       voucher_id INT AUTO_INCREMENT PRIMARY KEY,
       user_id INT NOT NULL,
       voucher_code VARCHAR(32) NOT NULL UNIQUE,
       points_cost INT NOT NULL,
       discount_value DECIMAL(10,2) NOT NULL,
       status ENUM('available', 'used') NOT NULL DEFAULT 'available',
       order_id INT NULL,
       claimed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
       used_at TIMESTAMP NULL,
       INDEX idx_vouchers_user (user_id)
     )
   `);

   await promiseDb.query(`
     CREATE TABLE IF NOT EXISTS user_sessions (
       token_hash CHAR(64) NOT NULL PRIMARY KEY,
       user_id BIGINT UNSIGNED NOT NULL,
       expires_at DATETIME NOT NULL,
       created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
       INDEX idx_user_sessions_user (user_id),
       INDEX idx_user_sessions_expiry (expires_at)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
   `);
   await promiseDb.query(`
     CREATE TABLE IF NOT EXISTS admin_audit_log (
       audit_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
       actor_user_id BIGINT UNSIGNED NOT NULL,
       actor_username VARCHAR(100) NOT NULL,
       actor_role VARCHAR(24) NOT NULL,
       target_type VARCHAR(32) NOT NULL,
       target_id VARCHAR(64) NOT NULL,
       action_title VARCHAR(120) NOT NULL,
       summary VARCHAR(500) NOT NULL,
       created_at DATETIME(3) NOT NULL,
       previous_hash CHAR(64) NOT NULL,
       entry_hash CHAR(64) NOT NULL
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
   `);
   await promiseDb.query(`
     CREATE TABLE IF NOT EXISTS admin_audit_chain_state (
       chain_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
       latest_hash CHAR(64) NOT NULL
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
   `);
   await promiseDb.query(
     'INSERT IGNORE INTO admin_audit_chain_state (chain_id, latest_hash) VALUES (1, ?)',
     [EMPTY_AUDIT_HASH]
   );

   const [orderIndexes] = await promiseDb.query('SHOW INDEX FROM orders');
   if (!orderIndexes.some(index => index.Key_name === 'idx_orders_xendit_reference')) {
     await promiseDb.query(
       'CREATE INDEX idx_orders_xendit_reference ON orders (xendit_reference_id)'
     );
   }

   const orderIdColumn = orderCols.find(c => c.Field === 'order_id');
   if (!orderIdColumn) {
     throw new Error('orders.order_id column is missing');
   }
   if (!String(orderIdColumn.Extra || '').includes('auto_increment')) {
     const integerType = String(orderIdColumn.Type || '').match(
       /^(tinyint|smallint|mediumint|int|integer|bigint)(?:\(\d+\))?(?: unsigned)?$/i
     );
     if (!integerType) {
       throw new Error(`orders.order_id must be an integer column to enable AUTO_INCREMENT (found ${orderIdColumn.Type})`);
     }

     const [duplicateOrderIds] = await promiseDb.query(
       `SELECT order_id, COUNT(*) AS duplicate_count
        FROM orders
        WHERE order_id IS NOT NULL
        GROUP BY order_id
        HAVING COUNT(*) > 1`
     );
     const [nullOrderIds] = await promiseDb.query(
       'SELECT COUNT(*) AS duplicate_count FROM orders WHERE order_id IS NULL'
     );
     if (Number(nullOrderIds[0].duplicate_count) > 0) {
       duplicateOrderIds.push({
         order_id: null,
         duplicate_count: Number(nullOrderIds[0].duplicate_count)
       });
     }

     if (duplicateOrderIds.length) {
       const migrationRowIdColumn = 'order_migration_row_id';
       let currentOrderCols = orderCols;
       let migrationRowId = currentOrderCols.find(c => c.Field === migrationRowIdColumn);
       if (!migrationRowId) {
         const existingAutoIncrementColumn = currentOrderCols.find(
           c => String(c.Extra || '').includes('auto_increment')
         );
         if (existingAutoIncrementColumn) {
           throw new Error(
             `Cannot safely repair duplicate order IDs while ${existingAutoIncrementColumn.Field} is AUTO_INCREMENT`
           );
         }
         await promiseDb.query(
           `ALTER TABLE orders ADD COLUMN ${migrationRowIdColumn} BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE`
         );
         [currentOrderCols] = await promiseDb.query('SHOW COLUMNS FROM orders');
         migrationRowId = currentOrderCols.find(c => c.Field === migrationRowIdColumn);
       }
       if (!String(migrationRowId?.Extra || '').includes('auto_increment')) {
         throw new Error(`orders.${migrationRowIdColumn} is not AUTO_INCREMENT`);
       }

       const [maxRows] = await promiseDb.query(
         'SELECT COALESCE(MAX(order_id), 0) + 1 AS next_order_id FROM orders'
       );
       let nextOrderId = Number(maxRows[0].next_order_id);
       if (!Number.isSafeInteger(nextOrderId) || nextOrderId <= 0) {
         throw new Error('Cannot safely allocate replacement order IDs');
       }

       const conn = await promiseDb.getConnection();
       let repairedCount = 0;
       try {
         await conn.beginTransaction();
         for (const duplicate of duplicateOrderIds) {
           const [rows] = await conn.query(
             `SELECT order_id, voucher_id, ${migrationRowIdColumn}
              FROM orders WHERE order_id <=> ? ORDER BY ${migrationRowIdColumn}`,
             [duplicate.order_id]
           );
           if (rows.length !== Number(duplicate.duplicate_count)) {
             throw new Error(`Order rows changed while repairing order_id ${duplicate.order_id}`);
           }

           const voucherIds = rows
             .filter(row => row.voucher_id !== null && row.voucher_id !== undefined)
             .map(row => String(row.voucher_id));
           if (new Set(voucherIds).size !== voucherIds.length) {
             throw new Error(`Cannot safely repair order_id ${duplicate.order_id}: duplicate voucher references`);
           }

           const rowsToReassign = duplicate.order_id === null ? rows : rows.slice(1);
           for (const row of rowsToReassign) {
             const [updateResult] = await conn.query(
               `UPDATE orders SET order_id = ?
                WHERE ${migrationRowIdColumn} = ? AND order_id <=> ?`,
               [nextOrderId, row[migrationRowIdColumn], duplicate.order_id]
             );
             if (updateResult.affectedRows !== 1) {
               throw new Error(`Could not assign a unique ID to order_id ${duplicate.order_id}`);
             }
             if (row.voucher_id !== null && row.voucher_id !== undefined) {
               await conn.query(
                 'UPDATE customer_vouchers SET order_id = ? WHERE voucher_id = ?',
                 [nextOrderId, row.voucher_id]
               );
             }
             nextOrderId += 1;
             repairedCount += 1;
           }
         }
         await conn.commit();
       } catch (migrationErr) {
         await conn.rollback();
         throw migrationErr;
       } finally {
         conn.release();
       }
       console.log(`Reassigned ${repairedCount} duplicate or null order ID(s)`);
     }

     const [orderIndexes] = await promiseDb.query('SHOW INDEX FROM orders');
     const hasUniqueOrderIdIndex = orderIndexes.some(
       index =>
         index.Column_name === 'order_id' &&
         Number(index.Seq_in_index) === 1 &&
         Number(index.Non_unique) === 0 &&
         orderIndexes.filter(candidate => candidate.Key_name === index.Key_name).length === 1
     );
     if (!hasUniqueOrderIdIndex) {
       if (orderIndexes.some(index => index.Key_name === 'uq_orders_order_id')) {
         await promiseDb.query('DROP INDEX uq_orders_order_id ON orders');
       }
       await promiseDb.query('ALTER TABLE orders ADD UNIQUE INDEX uq_orders_order_id (order_id)');
     }
     const [migrationRowIdColumns] = await promiseDb.query(
       "SHOW COLUMNS FROM orders LIKE 'order_migration_row_id'"
     );
     if (migrationRowIdColumns.length) {
       await promiseDb.query('ALTER TABLE orders DROP COLUMN order_migration_row_id');
     }
     await promiseDb.query(
       `ALTER TABLE orders MODIFY COLUMN order_id ${integerType[0]} NOT NULL AUTO_INCREMENT`
     );
     console.log('Enabled AUTO_INCREMENT on orders.order_id');
   }
   const [verifiedOrderIdColumns] = await promiseDb.query(
     "SHOW COLUMNS FROM orders LIKE 'order_id'"
   );
   if (!String(verifiedOrderIdColumns[0]?.Extra || '').includes('auto_increment')) {
     throw new Error('orders.order_id is not AUTO_INCREMENT after migration');
   }
   resolve();
 } catch (schemaErr) {
   console.error('Schema check failed:', schemaErr.stack || schemaErr);
   reject(schemaErr);
 }
 });
});


function requireRoles(...allowedRoles) {
 const roles = new Set(allowedRoles.map(role => String(role).toLowerCase()));
 return async (req, res, next) => {
   try {
     await databaseReady;
     const authorization = String(req.get('authorization') || '');
     const match = authorization.match(/^Bearer ([a-f0-9]{64})$/i);
     if (!match) {
       return res.status(401).json({ error: 'Sign in again to continue this staff action.' });
     }

     const tokenHash = crypto.createHash('sha256').update(match[1]).digest('hex');
     const [rows] = await promiseDb.query(
       `SELECT u.user_id, u.username, u.role
        FROM user_sessions s
        JOIN users u ON u.user_id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP()
        LIMIT 1`,
       [tokenHash]
     );
     if (!rows.length) {
       return res.status(401).json({ error: 'Your staff session has expired. Sign in again.' });
     }

     const user = rows[0];
     if (!roles.has(String(user.role || '').toLowerCase())) {
       return res.status(403).json({ error: 'Your account is not permitted to perform this action.' });
     }

     req.authenticatedUser = user;
     return next();
   } catch (err) {
     console.error('Staff authorization error:', err);
     return res.status(500).json({ error: 'Could not verify the staff session.' });
   }
 };
}


async function appendAuditEvent(conn, actor, targetType, targetId, actionTitle, summary) {
 const [stateRows] = await conn.query(
   'SELECT latest_hash FROM admin_audit_chain_state WHERE chain_id = 1 FOR UPDATE'
 );
 if (!stateRows.length) {
   throw new Error('Audit chain state is missing.');
 }

 const previousHash = String(stateRows[0].latest_hash);
 const createdAt = new Date().toISOString();
 const databaseTimestamp = createdAt.slice(0, 23).replace('T', ' ');
 const [result] = await conn.query(
   `INSERT INTO admin_audit_log
      (actor_user_id, actor_username, actor_role, target_type, target_id,
       action_title, summary, created_at, previous_hash, entry_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
   [
     actor.user_id,
     String(actor.username),
     String(actor.role).toLowerCase(),
     targetType,
     String(targetId),
     actionTitle,
     summary,
     databaseTimestamp,
     previousHash,
     EMPTY_AUDIT_HASH
   ]
 );
 const entry = {
   audit_id: result.insertId,
   actor_user_id: actor.user_id,
   actor_username: String(actor.username),
   actor_role: String(actor.role).toLowerCase(),
   target_type: targetType,
   target_id: String(targetId),
   action_title: actionTitle,
   summary,
   created_at: createdAt,
   previous_hash: previousHash
 };
 const entryHash = calculateAuditHash(entry);
 await conn.query(
   'UPDATE admin_audit_log SET entry_hash = ? WHERE audit_id = ?',
   [entryHash, result.insertId]
 );
 await conn.query(
   'UPDATE admin_audit_chain_state SET latest_hash = ? WHERE chain_id = 1',
   [entryHash]
 );
}


async function verifyAuditChain() {
 const conn = await promiseDb.getConnection();
 try {
   await conn.beginTransaction();
   const [rows] = await conn.query(
     `SELECT audit_id, actor_user_id, actor_username, actor_role, target_type, target_id,
             action_title, summary,
             DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS created_at_utc,
             previous_hash, entry_hash
      FROM admin_audit_log
      ORDER BY audit_id ASC`
   );
   const entries = rows.map(row => {
     const timestamp = new Date(row.created_at_utc);
     const createdAt = Number.isNaN(timestamp.getTime()) ? '' : timestamp.toISOString();
     return { ...row, created_at: createdAt };
   });

   const [stateRows] = await conn.query(
     'SELECT latest_hash FROM admin_audit_chain_state WHERE chain_id = 1 LIMIT 1'
   );
   const verification = verifyAuditEntries(
     entries,
     stateRows.length ? stateRows[0].latest_hash : null
   );
   await conn.commit();

   return {
     ...verification,
     entries: entries.reverse()
   };
 } catch (err) {
   await conn.rollback();
   throw err;
 } finally {
   conn.release();
 }
}


function normalizeOptionsArray(optionsInput) {
 if (Array.isArray(optionsInput)) {
   return optionsInput.map(o => String(o).trim()).filter(Boolean);
 }
 if (typeof optionsInput === 'string' && optionsInput.trim()) {
   try {
     const parsed = JSON.parse(optionsInput);
     if (Array.isArray(parsed)) {
       return parsed.map(o => String(o).trim()).filter(Boolean);
     }
   } catch (_) {
     return optionsInput.split(',').map(o => o.trim()).filter(Boolean);
   }
 }
 return [];
}


function hydrateOrderRow(row) {
 if (!row) return null;
 let items = [];
 if (row.items_json) {
   try {
     const parsed = JSON.parse(row.items_json);
     if (Array.isArray(parsed)) {
       items = parsed;
     }
   } catch (_) {
     items = [];
   }
 }
 const totalAmt = Number(row.total_amount || 0);
 const discountAmt = Number(row.discount_amount || 0);
 const subtotalAmt = row.subtotal_amount !== null && row.subtotal_amount !== undefined
   ? Number(row.subtotal_amount)
   : Number((totalAmt + discountAmt).toFixed(2));
 const earnedPts = Number(row.points_earned || 0) > 0
   ? Number(row.points_earned)
   : calculateEarnedPoints(totalAmt);


 const safeRow = Object.fromEntries(
   Object.entries(row).filter(([field]) => !field.toLowerCase().endsWith('_refno'))
 );

 return {
   ...safeRow,
   subtotal_amount: subtotalAmt,
   discount_amount: discountAmt,
   total_amount: totalAmt,
   points_earned: earnedPts,
   points_awarded: Number(row.points_awarded) === 1 ? 1 : 0,
   is_archived: Number(row.is_archived) === 1 ? 1 : 0,
   payment_method: row.payment_method || 'Cash',
   payment_status: row.payment_status || 'Unpaid',
   xendit_session_id: row.xendit_session_id || null,
   xendit_invoice_id: row.xendit_invoice_id || null,
   xendit_reference_id: row.xendit_reference_id || null,
   xendit_payment_id: row.xendit_payment_id || null,
   qr_scanned: Number(row.qr_scanned) === 1 ? 1 : 0,
   qr_scanned_at: row.qr_scanned_at || null,
   items
 };
}


function normalizeOrderCode(rawCode) {
 const cleaned = String(rawCode || '')
   .toUpperCase()
   .replace(/[^A-Z0-9]/g, '');
 if (!cleaned) return '';
 const match = cleaned.match(/^([A-Z]+)(\d+)$/);
 if (match) {
   return `${match[1]} ${match[2]}`;
 }
 return cleaned;
}


async function generateUniqueOrderCode() {
 for (let i = 0; i < 20; i++) {
   const num = Math.floor(100 + Math.random() * 900);
   const code = `MHK ${num}`;
   const [existing] = await promiseDb.query(
     'SELECT order_id FROM orders WHERE qr_code_hash = ? LIMIT 1',
     [code]
   );
   if (existing.length === 0) {
     return code;
   }
 }
 return `MHK ${Date.now().toString().slice(-4)}`;
}


async function generateUniqueVoucherCode() {
 for (let i = 0; i < 20; i++) {
   const num = Math.floor(1000 + Math.random() * 9000);
   const code = `VCH-${num}`;
   const [existing] = await promiseDb.query(
     'SELECT voucher_id FROM customer_vouchers WHERE voucher_code = ? LIMIT 1',
     [code]
   );
   if (existing.length === 0) {
     return code;
   }
 }
 return `VCH-${Date.now().toString().slice(-5)}`;
}


// --- API ROUTES ---


// 1. Root Health Check
app.get('/', (req, res) => {
 res.send('Mr. Hungry Kitchen API is running...');
});


app.get('/api/admin/audit-log', requireRoles('owner', 'admin'), async (req, res) => {
 try {
   const verification = await verifyAuditChain();
   return res.json({
     entries: verification.entries,
     chain_valid: verification.valid,
     entry_count: verification.entry_count,
     mismatch_entry_id: verification.mismatch_entry_id,
     verified_at: new Date().toISOString()
   });
 } catch (err) {
   console.error('GET /api/admin/audit-log error:', err);
   return res.status(500).json({ error: 'Could not load and verify the admin audit log.' });
 }
});


// 2. Get All Products (Menu Items)
app.get('/api/products', async (req, res) => {
 try {
   await databaseReady;
   const [results] = await promiseDb.query(
     'SELECT product_id, sku, name, category_name, description, price, is_available, stock_quantity, created_at, options_json, option_limit, image_url FROM products ORDER BY product_id ASC'
   );
   const formatted = results.map(row => ({
     ...row,
     image_url: row.image_url || null,
     options: normalizeOptionsArray(row.options_json),
     option_limit: Number(row.option_limit) > 0 ? Number(row.option_limit) : 1
   }));
   return res.json(formatted);
 } catch (err) {
   console.error('GET /api/products error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while fetching products' });
 }
});

app.get('/api/products/:id/image', async (req, res) => {
 const productId = Number(req.params.id);
 if (!Number.isInteger(productId) || productId <= 0) {
   return res.status(400).json({ error: 'Valid menu item ID is required' });
 }

 let conn;
 try {
   await databaseReady;
   conn = await promiseDb.getConnection();
   const [rows] = await conn.query(
     'SELECT image_mime_type, image_size, OCTET_LENGTH(image_data) AS legacy_image_size FROM products WHERE product_id = ? LIMIT 1',
     [productId]
   );
   if (!rows.length || !rows[0].image_mime_type) {
     return res.status(404).json({ error: 'Menu item image not found' });
   }
   let imageData;
   const imageSize = Number(rows[0].image_size || 0);
   if (imageSize > 0) {
     imageData = await readMenuImageInChunks(conn, productId, imageSize);
   } else if (Number(rows[0].legacy_image_size) > 0) {
     imageData = await readLegacyMenuImageInChunks(
       conn,
       productId,
       rows[0].legacy_image_size
     );
   }
   if (!imageData || !imageData.length) {
     return res.status(404).json({ error: 'Menu item image not found' });
   }
   res.set('Content-Type', rows[0].image_mime_type);
   res.set('Content-Length', String(imageData.length));
   res.set('Cache-Control', 'public, max-age=3600');
   res.set('X-Content-Type-Options', 'nosniff');
   return res.send(imageData);
 } catch (err) {
   console.error('GET /api/products/:id/image error:', err);
   return res.status(500).json({ error: 'Could not load menu item image' });
 } finally {
   if (conn) conn.release();
 }
});


// 2b. Toggle Product Availability (Staff Cashier & Admin)
app.patch('/api/products/:id/availability', requireRoles('cashier', 'owner', 'admin'), async (req, res) => {
 const { id } = req.params;
 const isAvailable = req.body.is_available ? 1 : 0;
 let conn;
 try {
   conn = await promiseDb.getConnection();
   await conn.beginTransaction();
   const [products] = await conn.query(
     'SELECT product_id, name, is_available FROM products WHERE product_id = ? FOR UPDATE',
     [id]
   );
   if (!products.length) {
     await conn.rollback();
     return res.status(404).json({ error: 'Menu item not found' });
   }
   if (Number(products[0].is_available) !== isAvailable) {
     await conn.query(
       'UPDATE products SET is_available = ? WHERE product_id = ?',
       [isAvailable, id]
     );
     await appendAuditEvent(
       conn,
       req.authenticatedUser,
       'menu_item',
       id,
       'Menu Item Availability Changed',
       `Marked the menu item ${isAvailable ? 'available' : 'unavailable'}.`
     );
   }
   await conn.commit();
   return res.json({
     message: 'Availability updated',
     product_id: Number(id),
     is_available: isAvailable
   });
 } catch (err) {
   if (conn) await conn.rollback();
   console.error('PATCH /api/products/:id/availability error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while updating availability' });
 } finally {
   if (conn) conn.release();
 }
});


// 2c. Update Product Details / Price / Availability / Options (Admin)
app.patch('/api/products/:id', requireRoles('owner', 'admin'), async (req, res) => {
 const { id } = req.params;
 const { name, category_name, description, price, is_available, options, option_limit } = req.body;
 const numericPrice = Number(price);
 if (!name || !String(name).trim() || Number.isNaN(numericPrice) || numericPrice < 0) {
   return res.status(400).json({ error: 'Valid item name and non-negative price are required' });
 }
 const availVal = is_available === undefined ? 1 : (is_available ? 1 : 0);
 const catVal = (category_name && String(category_name).trim()) || 'Main Dish';
 const descVal = description !== undefined ? String(description).trim() : '';
 const cleanOptions = normalizeOptionsArray(options);
 const optionsJson = cleanOptions.length > 0 ? JSON.stringify(cleanOptions) : null;
 const limitVal = Math.max(1, Number(option_limit) || 1);


 let conn;
 try {
   conn = await promiseDb.getConnection();
   await conn.beginTransaction();
   const [products] = await conn.query(
     'SELECT name, category_name, description, price, is_available, options_json, option_limit FROM products WHERE product_id = ? FOR UPDATE',
     [id]
   );
   if (!products.length) {
     await conn.rollback();
     return res.status(404).json({ error: 'Menu item not found' });
   }
   const current = products[0];
   const changedFields = [];
   if (String(current.name) !== String(name).trim()) changedFields.push('name');
   if (String(current.category_name) !== catVal) changedFields.push('category');
   if (String(current.description || '') !== descVal) changedFields.push('description');
   if (Number(current.price) !== Number(numericPrice.toFixed(2))) changedFields.push('price');
   if (Number(current.is_available) !== availVal) changedFields.push('availability');
   if (String(current.options_json || '') !== String(optionsJson || '')) changedFields.push('options');
   if (Number(current.option_limit) !== limitVal) changedFields.push('option limit');

   await conn.query(
     'UPDATE products SET name = ?, category_name = ?, description = ?, price = ?, is_available = ?, options_json = ?, option_limit = ? WHERE product_id = ?',
     [String(name).trim(), catVal, descVal, numericPrice.toFixed(2), availVal, optionsJson, limitVal, id]
   );
   if (changedFields.length) {
     await appendAuditEvent(
       conn,
       req.authenticatedUser,
       'menu_item',
       id,
       'Menu Item Updated',
       `Updated menu item "${String(name).trim()}" (${changedFields.join(', ')}).`
     );
   }
   await conn.commit();
   return res.json({
     message: 'Menu item updated',
     product_id: Number(id),
     name: String(name).trim(),
     category_name: catVal,
     description: descVal,
     price: Number(numericPrice.toFixed(2)),
     is_available: availVal,
     options: cleanOptions,
     option_limit: limitVal
   });
 } catch (err) {
   if (conn) await conn.rollback();
   console.error('PATCH /api/products/:id error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while updating menu item' });
 } finally {
   if (conn) conn.release();
 }
});


// 2d. Add New Product (Admin)
app.post('/api/products', requireRoles('owner', 'admin'), async (req, res) => {
 const { sku, name, category_name, description, price, stock_quantity, is_available, options, option_limit, image_data } = req.body;
 const numericPrice = Number(price);
 if (!name || !String(name).trim() || Number.isNaN(numericPrice) || numericPrice < 0) {
   return res.status(400).json({ error: 'Item name and valid price are required' });
 }
 let uploadedImage;
 try {
   uploadedImage = parseMenuImageDataUrl(image_data);
 } catch (err) {
   return res.status(400).json({ error: err.message });
 }
 const cleanSku = (sku && String(sku).trim()) || `MHK-${Date.now().toString().slice(-5)}`;
 const cleanCat = (category_name && String(category_name).trim()) || 'Main Dish';
 const cleanDesc = description ? String(description).trim() : 'Freshly prepared kitchen item';
 const cleanStock = Number.isNaN(Number(stock_quantity)) ? 50 : Math.max(0, Number(stock_quantity));
 const cleanAvail = is_available === 0 || is_available === false ? 0 : 1;
 const cleanOptions = normalizeOptionsArray(options);
 const optionsJson = cleanOptions.length > 0 ? JSON.stringify(cleanOptions) : null;
 const limitVal = Math.max(1, Number(option_limit) || 1);


 let conn;
 try {
   conn = await promiseDb.getConnection();
   await conn.beginTransaction();
   const [result] = await conn.query(
     'INSERT INTO products (sku, name, category_name, description, price, stock_quantity, is_available, options_json, option_limit, image_url, image_data, image_mime_type, image_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
     [
       cleanSku,
       String(name).trim(),
       cleanCat,
       cleanDesc,
       numericPrice.toFixed(2),
       cleanStock,
       cleanAvail,
       optionsJson,
       limitVal,
       null,
       null,
       uploadedImage?.mimeType || null,
       uploadedImage?.buffer.length || null
     ]
   );
   const imageUrl = uploadedImage ? `/api/products/${result.insertId}/image` : null;
   if (uploadedImage) {
     await appendMenuImageInChunks(conn, result.insertId, uploadedImage.buffer);
     await conn.query('UPDATE products SET image_url = ? WHERE product_id = ?', [imageUrl, result.insertId]);
   }
   await appendAuditEvent(
     conn,
     req.authenticatedUser,
     'menu_item',
     result.insertId,
     'Menu Item Added',
     `Added menu item "${String(name).trim()}".`
   );
   await conn.commit();
   return res.status(201).json({
     message: 'Menu item added',
     product_id: result.insertId,
     sku: cleanSku,
     name: String(name).trim(),
     category_name: cleanCat,
     description: cleanDesc,
     price: Number(numericPrice.toFixed(2)),
     stock_quantity: cleanStock,
     is_available: cleanAvail,
     options: cleanOptions,
     option_limit: limitVal,
     image_url: imageUrl
   });
 } catch (err) {
   if (conn) {
     try {
       await conn.rollback();
     } catch (rollbackErr) {
       console.error('POST /api/products rollback failed:', rollbackErr);
     }
   }
   console.error('POST /api/products error:', err);
   const errorDetails = String(err.sqlMessage || err.message || '').slice(0, 300);
   return res.status(500).json({
     error: 'Failed to add menu item.',
     code: typeof err.code === 'string' ? err.code : 'DATABASE_ERROR',
     ...(process.env.NODE_ENV === 'production' ? {} : { details: errorDetails })
   });
 } finally {
   if (conn) conn.release();
 }
});


// 2e. Delete a Product Permanently (Admin)
app.delete('/api/products/:id', requireRoles('owner', 'admin'), async (req, res) => {
 const { id } = req.params;
 let conn;
 try {
   conn = await promiseDb.getConnection();
   await conn.beginTransaction();
   const [products] = await conn.query(
     'SELECT name FROM products WHERE product_id = ? FOR UPDATE',
     [id]
   );
   if (!products.length) {
     await conn.rollback();
     return res.status(404).json({ error: 'Menu item not found' });
   }
   await conn.query('DELETE FROM product_image_chunks WHERE product_id = ?', [id]);
   await conn.query('DELETE FROM products WHERE product_id = ?', [id]);
   await appendAuditEvent(
     conn,
     req.authenticatedUser,
     'menu_item',
     id,
     'Menu Item Deleted',
     `Deleted menu item "${String(products[0].name)}".`
   );
   await conn.commit();
   return res.json({ message: 'Menu item deleted', product_id: Number(id) });
 } catch (err) {
   if (conn) await conn.rollback();
   console.error('DELETE /api/products/:id error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while deleting menu item' });
 } finally {
   if (conn) conn.release();
 }
});


// 3. Customer Registration (Email, Username, Password, Confirm Password -> role 'customer')
app.post('/api/register', async (req, res) => {
 const { email, username, password, confirmPassword } = req.body;
 if (!email || !username || !password || !confirmPassword) {
   return res.status(400).json({ error: 'Email, username, password, and confirm password are required' });
 }
 if (password !== confirmPassword) {
   return res.status(400).json({ error: 'Passwords do not match' });
 }
 try {
   const query = `
     INSERT INTO users (email, username, password, role, points_balance, must_change_password)
     VALUES (?, ?, ?, 'customer', 0, 0)
   `;
   const [result] = await promiseDb.query(query, [
     String(email).trim(),
     String(username).trim(),
     password
   ]);
   return res.status(201).json({
     message: 'User registered successfully',
     user: {
       id: result.insertId,
       user_id: result.insertId,
       email: String(email).trim(),
       username: String(username).trim(),
       role: 'customer',
       points_balance: 0
     }
   });
 } catch (err) {
   if (err.code === 'ER_DUP_ENTRY') {
     return res.status(400).json({ error: 'Email or username is already taken' });
   }
   console.error('POST /api/register error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error' });
 }
});


// 3b. Restricted Cashier / Admin Sign Up (Access Code + System-Generated Password)
app.post('/api/staff/signup', async (req, res) => {
 const email = String(req.body.email || '').trim();
 const username = String(req.body.username || '').trim();
 const role = String(req.body.role || '').trim().toLowerCase();
 const accessCode = String(req.body.accessCode || '').trim();


 if (!email || !username || !accessCode) {
   return res.status(400).json({ error: 'Email, username, and restricted access code are required' });
 }
 if (accessCode !== STAFF_SIGNUP_CODE) {
   return res.status(403).json({ error: 'Invalid restricted admin/staff access code' });
 }
 if (role !== 'cashier' && role !== 'admin') {
   return res.status(400).json({ error: 'Role must be either cashier or admin' });
 }


 try {
   const [existing] = await promiseDb.query(
     `SELECT
        EXISTS(SELECT 1 FROM users WHERE email = ?) AS email_exists,
        EXISTS(SELECT 1 FROM users WHERE username = ?) AS username_exists`,
     [email, username]
   );
   if (existing[0].email_exists) {
     return res.status(409).json({ error: 'Email is already registered' });
   }
   if (existing[0].username_exists) {
     return res.status(409).json({ error: 'Username is already taken' });
   }


   const generatedPassword = generateSystemPassword(12);
   const [result] = await promiseDb.query(
     `INSERT INTO users (email, username, password, role, points_balance, must_change_password)
      VALUES (?, ?, ?, ?, 0, 1)`,
     [email, username, generatedPassword, role]
   );


   return res.status(201).json({
     message: `${role.toUpperCase()} account created with system-generated password`,
     generatedPassword,
     user: {
       id: result.insertId,
       user_id: result.insertId,
       email,
       username,
       role,
       points_balance: 0,
       must_change_password: 1
     }
   });
 } catch (err) {
   if (err.code === 'ER_DUP_ENTRY') {
     return res.status(409).json({ error: 'Email or username is already taken' });
   }
   console.error('POST /api/staff/signup error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while creating staff/admin account' });
 }
});


// 4. User Login (Username or Email + Password)
app.post('/api/login', async (req, res) => {
 const { identifier, email, password } = req.body;
 const loginValue = identifier || email;
 if (!loginValue || !password) {
   return res.status(400).json({ error: 'Username/email and password are required' });
 }
 try {
   await databaseReady;
   const query = `
     SELECT user_id, username, email, role, points_balance
     FROM users
     WHERE (username = ? OR email = ?) AND password = ?
   `;
   const [results] = await promiseDb.query(query, [
     String(loginValue).trim(),
     String(loginValue).trim(),
     password
   ]);
   if (results.length === 0) {
     return res.status(401).json({ error: 'Invalid username/email or password' });
   }
   const u = results[0];
   await promiseDb.query('DELETE FROM user_sessions WHERE expires_at <= UTC_TIMESTAMP()');
   const sessionToken = crypto.randomBytes(32).toString('hex');
   const tokenHash = crypto.createHash('sha256').update(sessionToken).digest('hex');
   await promiseDb.query(
     'INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 12 HOUR))',
     [tokenHash, u.user_id]
   );
   return res.json({
     message: 'Login successful',
     sessionToken,
     user: {
       id: u.user_id,
       user_id: u.user_id,
       username: u.username,
       email: u.email,
       role: u.role,
       points_balance: Number(u.points_balance || 0)
     }
   });
 } catch (err) {
   console.error('POST /api/login error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error' });
 }
});


// 4b. Customer Loyalty Points & Vouchers Overview
app.get('/api/users/:id/loyalty', async (req, res) => {
 const userId = Number(req.params.id);
 if (!Number.isInteger(userId) || userId <= 0) {
   return res.status(400).json({ error: 'Valid user ID is required' });
 }


 try {
   const [userRows] = await promiseDb.query(
     'SELECT user_id, username, points_balance FROM users WHERE user_id = ? LIMIT 1',
     [userId]
   );
   if (userRows.length === 0) {
     return res.status(404).json({ error: 'User not found' });
   }


   const [vouchers] = await promiseDb.query(
     `SELECT voucher_id, user_id, voucher_code, points_cost, discount_value, status, order_id, claimed_at, used_at
      FROM customer_vouchers
      WHERE user_id = ?
      ORDER BY FIELD(status, 'available', 'used'), claimed_at DESC, voucher_id DESC`,
     [userId]
   );


   return res.json({
     user_id: userId,
     username: userRows[0].username,
     points_balance: Number(userRows[0].points_balance || 0),
     tiers: Object.values(VOUCHER_TIERS),
     vouchers: vouchers.map(v => ({
       ...v,
       points_cost: Number(v.points_cost),
       discount_value: Number(v.discount_value)
     }))
   });
 } catch (err) {
   console.error('GET /api/users/:id/loyalty error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while fetching points' });
 }
});


// 4c. Claim Voucher Using Loyalty Points (Non-Refundable Once Claimed)
app.post('/api/vouchers/claim', async (req, res) => {
 const userId = Number(req.body.user_id);
 const pointsCost = Number(req.body.points_cost);
 const tier = VOUCHER_TIERS[pointsCost];


 if (!Number.isInteger(userId) || userId <= 0) {
   return res.status(400).json({ error: 'Valid customer user_id is required' });
 }
 if (!tier) {
   return res.status(400).json({ error: 'Invalid voucher tier selected' });
 }


 const conn = await promiseDb.getConnection();
 try {
   await conn.beginTransaction();
   const [userRows] = await conn.query(
     'SELECT user_id, points_balance FROM users WHERE user_id = ? FOR UPDATE',
     [userId]
   );
   if (userRows.length === 0) {
     await conn.rollback();
     return res.status(404).json({ error: 'Customer account not found' });
   }


   const currentBalance = Number(userRows[0].points_balance || 0);
   if (currentBalance < tier.points) {
     await conn.rollback();
     return res.status(400).json({
       error: `Insufficient points. You need ${tier.points} points (current balance: ${currentBalance}).`
     });
   }


   const newBalance = currentBalance - tier.points;
   await conn.query('UPDATE users SET points_balance = ? WHERE user_id = ?', [newBalance, userId]);


   const voucherCode = await generateUniqueVoucherCode();
   const [insertRes] = await conn.query(
     `INSERT INTO customer_vouchers (user_id, voucher_code, points_cost, discount_value, status)
      VALUES (?, ?, ?, ?, 'available')`,
     [userId, voucherCode, tier.points, tier.discount.toFixed(2)]
   );


   await conn.commit();
   return res.status(201).json({
     message: `${tier.label} claimed! Saved to My Vouchers.`,
     points_balance: newBalance,
     voucher: {
       voucher_id: insertRes.insertId,
       user_id: userId,
       voucher_code: voucherCode,
       points_cost: tier.points,
       discount_value: tier.discount,
       status: 'available'
     }
   });
 } catch (err) {
   await conn.rollback();
   console.error('POST /api/vouchers/claim error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while claiming voucher' });
 } finally {
   conn.release();
 }
});


// 5. Place Order -> Generates Unique "MHK XXX" Code + Optional Voucher Discount + Saves Items JSON
app.use('/api/orders', (req, res, next) => {
 if (req.method !== 'POST') {
   return next();
 }
 databaseReady.then(() => next()).catch(err => {
   console.error('Order creation blocked because database initialization failed:', err.message);
   return res.status(503).json({
     error: 'Order service is unavailable because database setup did not complete. Check the backend startup logs.'
   });
 });
});


app.post('/api/orders', async (req, res) => {
 const { user_id, total_amount, status, items, voucher_id, payment_method, payment_status } = req.body;
 const numericUserId = Number(user_id);
 const subtotalAmount = Number(total_amount);


 if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
   return res.status(400).json({ error: 'A valid logged-in customer user_id is required to place an order' });
 }
 if (Number.isNaN(subtotalAmount) || subtotalAmount < 0) {
   return res.status(400).json({ error: 'Valid total_amount is required' });
 }


 const orderStatus = status || 'Pending';
 const cleanPaymentMethod = payment_method === 'Online' ? 'Online' : 'Cash';
 const cleanPaymentStatus = payment_status === 'Paid' ? 'Paid' : 'Pending';
 const cleanItems = Array.isArray(items) ? items : [];
 const itemsJson = JSON.stringify(cleanItems);
 const requestedVoucherId = voucher_id ? Number(voucher_id) : null;


 const conn = await promiseDb.getConnection();
 try {
   await conn.beginTransaction();


   let appliedVoucher = null;
   let discountAmount = 0;


   if (requestedVoucherId && Number.isInteger(requestedVoucherId) && requestedVoucherId > 0) {
     const [vRows] = await conn.query(
       `SELECT voucher_id, user_id, voucher_code, discount_value, status
        FROM customer_vouchers
        WHERE voucher_id = ? AND user_id = ?
        FOR UPDATE`,
       [requestedVoucherId, numericUserId]
     );
     if (vRows.length === 0) {
       await conn.rollback();
       return res.status(400).json({ error: 'Selected voucher was not found for your account' });
     }
     if (vRows[0].status !== 'available') {
       await conn.rollback();
       return res.status(400).json({ error: 'Selected voucher has already been used' });
     }
     appliedVoucher = vRows[0];
     discountAmount = Math.min(subtotalAmount, Number(appliedVoucher.discount_value || 0));
   }


   const finalPayableAmount = Math.max(0, Number((subtotalAmount - discountAmount).toFixed(2)));
   const pointsToEarn = calculateEarnedPoints(finalPayableAmount);
   const orderCode = await generateUniqueOrderCode();


   const query = `
     INSERT INTO orders (
       user_id, subtotal_amount, discount_amount, voucher_id, voucher_code,
       total_amount, points_earned, points_awarded, items_json,
       status, payment_method, payment_status, is_archived, qr_code_hash, qr_scanned
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, 0)
   `;
   const [result] = await conn.query(query, [
     numericUserId,
     subtotalAmount.toFixed(2),
     discountAmount.toFixed(2),
     appliedVoucher ? appliedVoucher.voucher_id : null,
     appliedVoucher ? appliedVoucher.voucher_code : null,
     finalPayableAmount.toFixed(2),
     pointsToEarn,
     itemsJson,
     orderStatus,
     cleanPaymentMethod,
     cleanPaymentStatus,
     orderCode
   ]);


   if (appliedVoucher) {
     await conn.query(
       `UPDATE customer_vouchers
        SET status = 'used', order_id = ?, used_at = NOW()
        WHERE voucher_id = ?`,
       [result.insertId, appliedVoucher.voucher_id]
     );
   }


   await conn.commit();


   const [createdRows] = await promiseDb.query(
     `SELECT o.*, u.username
      FROM orders o
      LEFT JOIN users u ON o.user_id = u.user_id
      WHERE o.order_id = ? LIMIT 1`,
     [result.insertId]
   );


   const hydrated = hydrateOrderRow(createdRows[0]) || {
     order_id: result.insertId,
     user_id: numericUserId,
     subtotal_amount: subtotalAmount,
     discount_amount: discountAmount,
     voucher_id: appliedVoucher ? appliedVoucher.voucher_id : null,
     voucher_code: appliedVoucher ? appliedVoucher.voucher_code : null,
     total_amount: finalPayableAmount,
     points_earned: pointsToEarn,
     points_awarded: 0,
     status: orderStatus,
     payment_method: cleanPaymentMethod,
     payment_status: cleanPaymentStatus,
     is_archived: 0,
     qr_code_hash: orderCode,
     qr_scanned: 0,
     items: cleanItems
   };


   return res.status(201).json({
     message: 'Order placed successfully',
     orderId: result.insertId,
     orderCode,
     order: hydrated
   });
 } catch (err) {
   await conn.rollback();
   console.error('POST /api/orders error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while creating order' });
 } finally {
   conn.release();
 }
});


// 5a-2. Xendit Hosted Checkout (GCash / Maya)
app.post('/api/payments/xendit/invoice', async (req, res) => {
 const numericOrderId = Number(req.body.order_id);
 const numericUserId = Number(req.body.user_id);

 if (!Number.isInteger(numericOrderId) || numericOrderId <= 0) {
   return res.status(400).json({ error: 'Valid order_id is required for Xendit payment' });
 }
 if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
   return res.status(400).json({ error: 'Valid user_id is required for Xendit payment' });
 }

 const secretKey = String(process.env.XENDIT_SECRET_KEY || '').trim();
 const frontendReturnUrl = String(process.env.FRONTEND_RETURN_URL || '').trim();
 if (!secretKey) {
   return res.status(503).json({ error: 'XENDIT_SECRET_KEY is missing from the backend environment.' });
 }
 if (!frontendReturnUrl) {
   return res.status(503).json({ error: 'The Xendit frontend return URL is not configured on the server.' });
 }

 let frontendUrl;
 try {
   frontendUrl = new URL(frontendReturnUrl);
 } catch {
   return res.status(503).json({ error: 'The Xendit frontend return URL is invalid.' });
 }
 if (frontendUrl.protocol !== 'https:') {
   return res.status(503).json({ error: 'The Xendit frontend return URL must use HTTPS.' });
 }

 try {
   const [orderRows] = await promiseDb.query(
     `SELECT o.*, u.email AS user_email
      FROM orders o
      LEFT JOIN users u ON o.user_id = u.user_id
      WHERE o.order_id = ? LIMIT 1`,
     [numericOrderId]
   );
   if (orderRows.length === 0) {
     return res.status(404).json({ error: 'Order not found' });
   }

   const order = orderRows[0];
   if (Number(order.user_id) !== numericUserId) {
     return res.status(403).json({ error: 'Order does not belong to this user' });
   }

   const amount = Number(order.total_amount);
   if (!Number.isFinite(amount) || amount <= 0) {
     return res.status(400).json({ error: 'Online payment amount must be greater than ₱0.00' });
   }
   if (String(order.payment_status || '').toLowerCase() === 'paid') {
     return res.status(409).json({ error: 'This order has already been paid.' });
   }

   const orderCode = String(order.qr_code_hash || `MHK ${numericOrderId}`).trim();
   const referenceId = `MHK-${numericOrderId}-${crypto.randomBytes(12).toString('hex')}`;
   const successUrl = new URL(frontendUrl);
   successUrl.searchParams.set('xendit_status', 'success');
   successUrl.searchParams.set('xendit_order', orderCode);
   const cancelUrl = new URL(frontendUrl);
   cancelUrl.searchParams.set('xendit_status', 'cancelled');
   cancelUrl.searchParams.set('xendit_order', orderCode);

   const customerEmail = String(order.user_email || '').trim();

   await promiseDb.query(
     `UPDATE orders
      SET payment_method = 'Online', payment_status = 'Pending',
          xendit_session_id = NULL, xendit_invoice_id = NULL,
          xendit_reference_id = ?, xendit_payment_id = NULL
      WHERE order_id = ?`,
     [referenceId, numericOrderId]
   );

   const invoicePayload = {
     external_id: referenceId,
     amount: Number(amount.toFixed(2)),
     currency: 'PHP',
     invoice_duration: 86400,
     payment_methods: ['GCASH', 'PAYMAYA'],
     description: `Mr. Hungry Kitchen Order ${orderCode}`,
     success_redirect_url: successUrl.toString(),
     failure_redirect_url: cancelUrl.toString()
   };
   if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
     invoicePayload.payer_email = customerEmail;
   }

   const xenditResponse = await fetch('https://api.xendit.co/v2/invoices', {
     method: 'POST',
     headers: {
       Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
       'Content-Type': 'application/json',
       Accept: 'application/json'
     },
     body: JSON.stringify(invoicePayload)
   });
   const responseText = await xenditResponse.text();
   let invoice;
   try {
     invoice = responseText ? JSON.parse(responseText) : {};
   } catch {
     invoice = {};
   }

   if (!xenditResponse.ok) {
     const providerError = describeXenditError(invoice, secretKey);
     console.error('Xendit invoice creation failed:', xenditResponse.status, providerError || 'No provider details returned');
     return res.status(502).json({
       error: `Xendit rejected invoice creation${providerError ? ` (${providerError})` : ` (HTTP ${xenditResponse.status})`}.`
     });
   }
   if (!invoice.id || !invoice.invoice_url) {
     console.error('Xendit invoice response is missing its ID or invoice URL');
     return res.status(502).json({ error: 'Xendit did not return a usable invoice URL.' });
   }

   await promiseDb.query(
     `UPDATE orders SET xendit_invoice_id = ?
      WHERE order_id = ? AND xendit_reference_id = ?`,
     [invoice.id, numericOrderId, referenceId]
   );

   return res.json({
     mode: 'xendit',
     invoice_id: invoice.id,
     payment_url: invoice.invoice_url
   });
 } catch (err) {
   console.error('POST /api/payments/xendit/invoice error:', err);
   return res.status(502).json({ error: 'Failed to initialize Xendit checkout.' });
 }
});

async function applyXenditInvoiceStatus(invoice) {
 const invoiceId = String(invoice?.id || '').trim();
 const referenceId = String(invoice?.external_id || '').trim();
 if (!invoiceId || !referenceId) {
   return { outcome: 'invalid' };
 }

 const [orderRows] = await promiseDb.query(
   `SELECT order_id, total_amount, payment_status, xendit_invoice_id
    FROM orders WHERE xendit_reference_id = ? LIMIT 1`,
   [referenceId]
 );
 if (orderRows.length === 0) {
   return { outcome: 'unknown' };
 }

 const order = orderRows[0];
 if (String(order.xendit_invoice_id || '') !== invoiceId) {
   return { outcome: 'stale' };
 }

 const status = String(invoice.status || '').toUpperCase();
 if (status === 'PAID') {
   const amount = Number(invoice.amount);
   const paidAmount = invoice.paid_amount === undefined || invoice.paid_amount === null
     ? amount
     : Number(invoice.paid_amount);
   const expectedAmount = Number(order.total_amount);
   if (
     (invoice.currency !== undefined &&
       invoice.currency !== null &&
       String(invoice.currency).toUpperCase() !== 'PHP') ||
     !Number.isFinite(amount) ||
     !Number.isFinite(paidAmount) ||
     Math.round(amount * 100) !== Math.round(expectedAmount * 100) ||
     Math.round(paidAmount * 100) !== Math.round(expectedAmount * 100)
   ) {
     return { outcome: 'invalid' };
   }

   await promiseDb.query(
     `UPDATE orders
      SET payment_method = 'Online', payment_status = 'Paid',
          xendit_payment_id = COALESCE(?, xendit_payment_id)
      WHERE order_id = ? AND xendit_invoice_id = ? AND payment_status <> 'Paid'`,
     [invoice.payment_id ? String(invoice.payment_id) : null, order.order_id, invoiceId]
   );
   return { outcome: 'processed', payment_status: 'Paid' };
 }

 if (status === 'EXPIRED' && String(order.payment_status).toLowerCase() !== 'paid') {
   await promiseDb.query(
     `UPDATE orders SET payment_method = 'Online', payment_status = 'Failed'
      WHERE order_id = ? AND xendit_invoice_id = ? AND payment_status <> 'Paid'`,
     [order.order_id, invoiceId]
   );
   return { outcome: 'processed', payment_status: 'Failed' };
 }

 return { outcome: 'ignored', payment_status: order.payment_status || 'Pending' };
}

app.post('/api/payments/xendit/verify', async (req, res) => {
 const numericOrderId = Number(req.body.order_id);
 const numericUserId = Number(req.body.user_id);
 if (!Number.isInteger(numericOrderId) || numericOrderId <= 0 ||
     !Number.isInteger(numericUserId) || numericUserId <= 0) {
   return res.status(400).json({ error: 'Valid order_id and user_id are required.' });
 }

 const secretKey = String(process.env.XENDIT_SECRET_KEY || '').trim();
 if (!secretKey) {
   return res.status(503).json({ error: 'XENDIT_SECRET_KEY is missing from the backend environment.' });
 }

 try {
   const [orderRows] = await promiseDb.query(
     `SELECT order_id, user_id, xendit_invoice_id, xendit_reference_id
      FROM orders WHERE order_id = ? LIMIT 1`,
     [numericOrderId]
   );
   if (orderRows.length === 0) {
     return res.status(404).json({ error: 'Order not found.' });
   }
   const order = orderRows[0];
   if (Number(order.user_id) !== numericUserId) {
     return res.status(403).json({ error: 'Order does not belong to this user.' });
   }
   if (!order.xendit_invoice_id || !order.xendit_reference_id) {
     return res.status(409).json({ error: 'This order has no Xendit invoice to verify.' });
   }

   const xenditResponse = await fetch(
     `https://api.xendit.co/v2/invoices/${encodeURIComponent(order.xendit_invoice_id)}`,
     {
       headers: {
         Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
         Accept: 'application/json'
       }
     }
   );
   const responseText = await xenditResponse.text();
   let invoice;
   try {
     invoice = responseText ? JSON.parse(responseText) : {};
   } catch {
     invoice = {};
   }
   if (!xenditResponse.ok) {
     const providerError = describeXenditError(invoice, secretKey);
     console.error('Xendit invoice verification failed:', xenditResponse.status, providerError || 'No provider details returned');
     return res.status(502).json({
       error: `Xendit rejected invoice verification${providerError ? ` (${providerError})` : ` (HTTP ${xenditResponse.status})`}.`
     });
   }

   const result = await applyXenditInvoiceStatus(invoice);
   if (result.outcome === 'invalid' || result.outcome === 'stale' || result.outcome === 'unknown') {
     return res.status(409).json({ error: 'Xendit invoice details did not match this order.' });
   }
   return res.json({ payment_status: result.payment_status || 'Pending' });
 } catch (err) {
   console.error('POST /api/payments/xendit/verify error:', err);
   return res.status(502).json({ error: 'Failed to verify the Xendit invoice.' });
 }
});


app.post('/api/payments/xendit/webhook', async (req, res) => {
 const expectedToken = String(process.env.XENDIT_WEBHOOK_TOKEN || '').trim();
 const receivedToken = String(req.get('x-callback-token') || '').trim();
 if (!expectedToken) {
   console.error('Xendit webhook received without XENDIT_WEBHOOK_TOKEN configured');
   return res.status(503).json({ error: 'Xendit webhook is not configured.' });
 }
 const expectedBuffer = Buffer.from(expectedToken);
 const receivedBuffer = Buffer.from(receivedToken);
 if (
   expectedBuffer.length !== receivedBuffer.length ||
   !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
 ) {
   return res.status(401).json({ error: 'Invalid Xendit webhook token.' });
 }

 try {
   const event = String(req.body?.event || '');
   const isSessionEvent = ['payment_session.completed', 'payment_session.expired'].includes(event);
   if (isSessionEvent) {
     const session = req.body?.data;
     const referenceId = String(session?.reference_id || '').trim();
     if (!referenceId || !session || typeof session !== 'object') {
       return res.status(400).json({ error: 'Invalid Xendit session webhook payload.' });
     }

     const [orderRows] = await promiseDb.query(
       'SELECT order_id, total_amount, payment_status FROM orders WHERE xendit_reference_id = ? LIMIT 1',
       [referenceId]
     );
     if (orderRows.length === 0) {
       console.warn('Ignoring Xendit webhook for an unknown reference:', referenceId);
       return res.status(200).json({ message: 'Unknown payment reference ignored.' });
     }
     const order = orderRows[0];
     if (event === 'payment_session.completed') {
       const receivedAmount = Number(session.amount);
       if (
         session.status !== 'COMPLETED' ||
         session.session_type !== 'PAY' ||
         session.currency !== 'PHP' ||
         !session.payment_id ||
         !Number.isFinite(receivedAmount) ||
         Math.round(receivedAmount * 100) !== Math.round(Number(order.total_amount) * 100)
       ) {
         console.error('Xendit completed webhook did not match the expected order amount or status');
         return res.status(400).json({ error: 'Xendit payment details do not match the order.' });
       }
       await promiseDb.query(
         `UPDATE orders
          SET payment_method = 'Online', payment_status = 'Paid', xendit_payment_id = ?
          WHERE order_id = ? AND xendit_reference_id = ?`,
         [String(session.payment_id), order.order_id, referenceId]
       );
     } else if (session.status === 'EXPIRED' && String(order.payment_status).toLowerCase() !== 'paid') {
       await promiseDb.query(
         `UPDATE orders SET payment_method = 'Online', payment_status = 'Failed'
          WHERE order_id = ? AND xendit_reference_id = ? AND payment_status <> 'Paid'`,
         [order.order_id, referenceId]
       );
     }

     return res.status(200).json({ message: 'Xendit session webhook processed.' });
   }

   const invoiceStatus = String(req.body?.status || '').toUpperCase();
   if (!['PAID', 'EXPIRED'].includes(invoiceStatus)) {
     return res.status(200).json({ message: 'Webhook event ignored.' });
   }

   const result = await applyXenditInvoiceStatus(req.body);
   if (result.outcome === 'unknown' || result.outcome === 'stale') {
     console.warn('Ignoring Xendit webhook for an unknown or stale invoice:', req.body?.id || '');
     return res.status(200).json({ message: 'Unknown invoice ignored.' });
   }
   if (result.outcome === 'invalid') {
     console.error('Xendit invoice webhook did not match the expected order amount or status');
     return res.status(400).json({ error: 'Xendit invoice details do not match the order.' });
   }

   return res.status(200).json({ message: 'Xendit invoice webhook processed.' });
 } catch (err) {
   console.error('POST /api/payments/xendit/webhook error:', err);
   return res.status(500).json({ error: 'Failed to process Xendit webhook.' });
 }
});


// 5b. Lookup Order by Code ("MHK 274") OR List Customer / Archived Orders
app.get('/api/orders', async (req, res) => {
 const { code, user_id, archived } = req.query;


 try {
   if (code) {
     const normalized = normalizeOrderCode(code);
     const compact = normalized.replace(/\s+/g, '');
     const numericPart = normalized.replace(/^[A-Z]+\s*/, '');


     let query = `
       SELECT o.*, u.username
       FROM orders o
       LEFT JOIN users u ON o.user_id = u.user_id
       WHERE UPPER(REPLACE(o.qr_code_hash, ' ', '')) = ?
     `;
     const params = [compact];


     if (/^\d+$/.test(numericPart) && compact === numericPart) {
       query += ' OR o.order_id = ?';
       params.push(Number(numericPart));
     }


     query += ' ORDER BY o.order_id DESC LIMIT 1';
     const [rows] = await promiseDb.query(query, params);
     if (rows.length === 0) {
       return res.status(404).json({ error: `No order found matching code "${code}"` });
     }
     const foundOrder = rows[0];
     return res.json({ order: hydrateOrderRow(foundOrder) });
   }


   if (user_id) {
     const numericUserId = Number(user_id);
     if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
       return res.status(400).json({ error: 'Valid user_id is required' });
     }
     const [rows] = await promiseDb.query(
       `SELECT o.*, u.username
        FROM orders o
        LEFT JOIN users u ON o.user_id = u.user_id
        WHERE o.user_id = ?
        ORDER BY o.order_date DESC, o.order_id DESC`,
       [numericUserId]
     );
     return res.json(rows.map(hydrateOrderRow));
   }


   if (archived === '1' || archived === 'true') {
     const [rows] = await promiseDb.query(
       `SELECT o.*, u.username
        FROM orders o
        LEFT JOIN users u ON o.user_id = u.user_id
        WHERE o.is_archived = 1
        ORDER BY o.order_date DESC, o.order_id DESC`
     );
     return res.json(rows.map(hydrateOrderRow));
   }


   const [rows] = await promiseDb.query(
     `SELECT o.*, u.username
      FROM orders o
      LEFT JOIN users u ON o.user_id = u.user_id
      WHERE o.is_archived = 0
      ORDER BY o.order_date DESC, o.order_id DESC`
   );
   return res.json(rows.map(hydrateOrderRow));
 } catch (err) {
   console.error('GET /api/orders error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while fetching orders' });
 }
});

app.patch('/api/orders/:id/scan', requireRoles('cashier', 'owner', 'admin'), async (req, res) => {
 const orderId = Number(req.params.id);
 if (!Number.isInteger(orderId) || orderId <= 0) {
   return res.status(400).json({ error: 'Valid order ID is required' });
 }

 let conn;
 try {
   conn = await promiseDb.getConnection();
   await conn.beginTransaction();
   const [orders] = await conn.query(
     'SELECT qr_scanned, qr_code_hash FROM orders WHERE order_id = ? FOR UPDATE',
     [orderId]
   );
   if (!orders.length) {
     await conn.rollback();
     return res.status(404).json({ error: 'Order not found' });
   }
   if (Number(orders[0].qr_scanned) !== 1) {
     await conn.query(
       'UPDATE orders SET qr_scanned = 1, qr_scanned_at = COALESCE(qr_scanned_at, NOW()) WHERE order_id = ?',
       [orderId]
     );
     await appendAuditEvent(
       conn,
       req.authenticatedUser,
       'order',
       orderId,
       'Order QR Scanned',
       `Scanned order #${orderId} (${String(orders[0].qr_code_hash || orderId)}).`
     );
   }
   await conn.commit();
   const [rows] = await promiseDb.query(
     `SELECT o.*, u.username
      FROM orders o
      LEFT JOIN users u ON o.user_id = u.user_id
      WHERE o.order_id = ?`,
     [orderId]
   );
   return res.json({ order: hydrateOrderRow(rows[0]) });
 } catch (err) {
   if (conn) await conn.rollback();
   console.error('PATCH /api/orders/:id/scan error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while marking order as scanned' });
 } finally {
   if (conn) conn.release();
 }
});


// 5c. Archive / Restore Order (Awards Loyalty Points Once When Completed & Archived)
app.patch('/api/orders/:id/archive', requireRoles('cashier', 'owner', 'admin'), async (req, res) => {
 const orderId = Number(req.params.id);
 const isArchived = req.body.is_archived ? 1 : 0;
 if (!Number.isInteger(orderId) || orderId <= 0) {
   return res.status(400).json({ error: 'Valid order ID is required' });
 }


 const conn = await promiseDb.getConnection();
 try {
   await conn.beginTransaction();


   const [orderRows] = await conn.query(
     'SELECT * FROM orders WHERE order_id = ? FOR UPDATE',
     [orderId]
   );
   if (orderRows.length === 0) {
     await conn.rollback();
     return res.status(404).json({ error: 'Order not found' });
   }


   const order = orderRows[0];
   let awardedPointsNow = 0;
   let resultingPaymentStatus = order.payment_status;
   let resultingPointsEarned = Number(order.points_earned || 0);
   let resultingPointsAwarded = Number(order.points_awarded) === 1 ? 1 : 0;


   if (isArchived === 1) {
     const earned = Number(order.points_earned || 0) > 0
       ? Number(order.points_earned)
       : calculateEarnedPoints(order.total_amount);
     resultingPointsEarned = earned;
     resultingPointsAwarded = 1;
     resultingPaymentStatus =
       String(order.payment_status || '').toLowerCase() === 'failed' ? 'Failed' : 'Paid';


     const alreadyAwarded = Number(order.points_awarded) === 1;
     await conn.query(
       `UPDATE orders
        SET is_archived = 1,
            status = 'Completed',
            payment_status = CASE WHEN payment_status = 'Failed' THEN 'Failed' ELSE 'Paid' END,
            points_earned = ?,
            points_awarded = 1
        WHERE order_id = ?`,
       [earned, orderId]
     );


     if (!alreadyAwarded && earned > 0 && order.user_id) {
       await conn.query(
         'UPDATE users SET points_balance = points_balance + ? WHERE user_id = ?',
         [earned, order.user_id]
       );
       awardedPointsNow = earned;
     }
   } else {
     await conn.query(
       "UPDATE orders SET is_archived = 0, status = 'Pending' WHERE order_id = ?",
       [orderId]
     );
   }

   const resultingStatus = isArchived === 1 ? 'Completed' : 'Pending';
   if (
     Number(order.is_archived) !== isArchived ||
     String(order.status || '') !== resultingStatus ||
     String(order.payment_status || '') !== String(resultingPaymentStatus || '') ||
     Number(order.points_earned || 0) !== resultingPointsEarned ||
     Number(order.points_awarded || 0) !== resultingPointsAwarded
   ) {
     await appendAuditEvent(
       conn,
       req.authenticatedUser,
       'order',
       orderId,
       'Order Status Changed',
       isArchived === 1
         ? `Marked order #${orderId} completed and archived.`
         : `Restored order #${orderId} to pending and removed it from the archive.`
     );
   }

   await conn.commit();


   const [updatedRows] = await promiseDb.query(
     `SELECT o.*, u.username
      FROM orders o
      LEFT JOIN users u ON o.user_id = u.user_id
      WHERE o.order_id = ? LIMIT 1`,
     [orderId]
   );


   return res.json({
     message: isArchived ? 'Order completed & archived' : 'Order restored from archive',
     order_id: orderId,
     is_archived: isArchived,
     points_awarded_now: awardedPointsNow,
     order: hydrateOrderRow(updatedRows[0])
   });
 } catch (err) {
   await conn.rollback();
   console.error('PATCH /api/orders/:id/archive error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while updating order archive status' });
 } finally {
   conn.release();
 }
});


// 5d. Delete Order Permanently
app.delete('/api/orders/:id', requireRoles('cashier', 'owner', 'admin'), async (req, res) => {
 const { id } = req.params;
 let conn;
 try {
   conn = await promiseDb.getConnection();
   await conn.beginTransaction();
   const [orders] = await conn.query(
     'SELECT qr_code_hash FROM orders WHERE order_id = ? FOR UPDATE',
     [id]
   );
   if (!orders.length) {
     await conn.rollback();
     return res.status(404).json({ error: 'Order not found' });
   }
   await conn.query('DELETE FROM orders WHERE order_id = ?', [id]);
   await appendAuditEvent(
     conn,
     req.authenticatedUser,
     'order',
     id,
     'Order Deleted',
     `Deleted order #${id}${orders[0].qr_code_hash ? ` (${orders[0].qr_code_hash})` : ''}.`
   );
   await conn.commit();
   return res.json({ message: 'Order deleted', order_id: Number(id) });
 } catch (err) {
   if (conn) await conn.rollback();
   console.error('DELETE /api/orders/:id error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while deleting order' });
 } finally {
   if (conn) conn.release();
 }
});


// 6. Create a Table Reservation (Requires Logged-In Customer Account)
app.post('/api/reservations', async (req, res) => {
 const { user_id, full_name, phone, reservation_date, reservation_time, guests, notes } = req.body;
 const numericUserId = Number(user_id);


 if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
   return res.status(401).json({ error: 'You must be logged in to a customer account to make a reservation' });
 }


 if (!full_name || !phone || !reservation_date || !reservation_time || !guests) {
   return res.status(400).json({ error: 'Full name, phone, date, time, and guests are required' });
 }


 try {
   const [userRows] = await promiseDb.query(
     'SELECT user_id, role FROM users WHERE user_id = ? LIMIT 1',
     [numericUserId]
   );
   if (userRows.length === 0) {
     return res.status(401).json({ error: 'Customer account not found. Please log in again.' });
   }


   const query = `
     INSERT INTO reservations (user_id, full_name, phone, reservation_date, reservation_time, guests, notes, status, is_archived)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending', 0)
   `;
   const [result] = await promiseDb.query(query, [
     numericUserId,
     String(full_name).trim(),
     String(phone).trim(),
     reservation_date,
     reservation_time,
     Number(guests),
     notes ? String(notes).trim() : ''
   ]);
   return res.status(201).json({
     message: 'Reservation submitted',
     reservation_id: result.insertId,
     user_id: numericUserId
   });
 } catch (err) {
   console.error('POST /api/reservations error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while saving reservation' });
 }
});


// 7. Get Reservations (Strict Privacy: Customer sees ONLY own; Staff/Admin see ALL)
app.get('/api/reservations', async (req, res) => {
 const { user_id, role, include_archived } = req.query;
 const normalizedRole = String(role || 'customer').toLowerCase();
 const isStaffOrAdmin = normalizedRole === 'cashier' || normalizedRole === 'owner' || normalizedRole === 'admin';


 try {
   let query = `
     SELECT r.*, u.username
     FROM reservations r
     LEFT JOIN users u ON r.user_id = u.user_id
   `;
   const params = [];


   if (isStaffOrAdmin) {
     if (include_archived !== '1' && include_archived !== 'true') {
       query += ' WHERE r.is_archived = 0';
     }
     query += ' ORDER BY r.reservation_date ASC, r.reservation_time ASC';
   } else {
     const numericUserId = Number(user_id);
     if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
       return res.status(401).json({ error: 'Valid logged-in customer user_id is required to view reservations' });
     }
     query += ' WHERE r.user_id = ? ORDER BY r.reservation_date DESC, r.reservation_time DESC';
     params.push(numericUserId);
   }


   const [results] = await promiseDb.query(query, params);
   return res.json(results);
 } catch (err) {
   console.error('GET /api/reservations error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while fetching reservations' });
 }
});


// 8. Accept or Reject a Reservation (Cashier / Admin)
app.patch('/api/reservations/:id/status', requireRoles('cashier', 'owner', 'admin'), async (req, res) => {
 const { id } = req.params;
 const { status } = req.body;
 if (!['Pending', 'Accepted', 'Rejected'].includes(status)) {
   return res.status(400).json({ error: 'Invalid status value' });
 }
 let conn;
 try {
   conn = await promiseDb.getConnection();
   await conn.beginTransaction();
   const [reservations] = await conn.query(
     'SELECT status FROM reservations WHERE reservation_id = ? FOR UPDATE',
     [id]
   );
   if (!reservations.length) {
     await conn.rollback();
     return res.status(404).json({ error: 'Reservation not found' });
   }
   if (String(reservations[0].status) !== status) {
     await conn.query(
       'UPDATE reservations SET status = ? WHERE reservation_id = ?',
       [status, id]
     );
     await appendAuditEvent(
       conn,
       req.authenticatedUser,
       'reservation',
       id,
       'Reservation Status Changed',
       `Changed reservation #${id} to ${status}.`
     );
   }
   await conn.commit();
   return res.json({ message: `Reservation marked as ${status}`, reservation_id: Number(id), status });
 } catch (err) {
   if (conn) await conn.rollback();
   console.error('PATCH /api/reservations/:id/status error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while updating status' });
 } finally {
   if (conn) conn.release();
 }
});


// 9. Archive or Restore a Reservation (Cashier / Admin)
app.patch('/api/reservations/:id/archive', requireRoles('cashier', 'owner', 'admin'), async (req, res) => {
 const { id } = req.params;
 const isArchived = req.body.is_archived ? 1 : 0;
 let conn;
 try {
   conn = await promiseDb.getConnection();
   await conn.beginTransaction();
   const [reservations] = await conn.query(
     'SELECT is_archived FROM reservations WHERE reservation_id = ? FOR UPDATE',
     [id]
   );
   if (!reservations.length) {
     await conn.rollback();
     return res.status(404).json({ error: 'Reservation not found' });
   }
   if (Number(reservations[0].is_archived) !== isArchived) {
     await conn.query(
       'UPDATE reservations SET is_archived = ? WHERE reservation_id = ?',
       [isArchived, id]
     );
     await appendAuditEvent(
       conn,
       req.authenticatedUser,
       'reservation',
       id,
       isArchived ? 'Reservation Archived' : 'Reservation Restored',
       isArchived
         ? `Archived reservation #${id}.`
         : `Restored reservation #${id} from the archive.`
     );
   }
   await conn.commit();
   return res.json({
     message: isArchived ? 'Reservation archived' : 'Reservation restored',
     reservation_id: Number(id),
     is_archived: isArchived
   });
 } catch (err) {
   if (conn) await conn.rollback();
   console.error('PATCH /api/reservations/:id/archive error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while archiving reservation' });
 } finally {
   if (conn) conn.release();
 }
});


// 10. Delete a Reservation Permanently (Cashier / Admin)
app.delete('/api/reservations/:id', requireRoles('cashier', 'owner', 'admin'), async (req, res) => {
 const { id } = req.params;
 let conn;
 try {
   conn = await promiseDb.getConnection();
   await conn.beginTransaction();
   const [reservations] = await conn.query(
     'SELECT reservation_id FROM reservations WHERE reservation_id = ? FOR UPDATE',
     [id]
   );
   if (!reservations.length) {
     await conn.rollback();
     return res.status(404).json({ error: 'Reservation not found' });
   }
   await conn.query('DELETE FROM reservations WHERE reservation_id = ?', [id]);
   await appendAuditEvent(
     conn,
     req.authenticatedUser,
     'reservation',
     id,
     'Reservation Deleted',
     `Deleted reservation #${id}.`
   );
   await conn.commit();
   return res.json({ message: 'Reservation deleted', reservation_id: Number(id) });
 } catch (err) {
   if (conn) await conn.rollback();
   console.error('DELETE /api/reservations/:id error:', err);
   return res.status(500).json({ error: err.sqlMessage || 'Database error while deleting reservation' });
 } finally {
   if (conn) conn.release();
 }
});

app.use((err, req, res, next) => {
 if (err?.type === 'entity.too.large') {
   return res.status(413).json({ error: 'Request body is too large. Dish photos must be 5 MB or smaller.' });
 }
 return next(err);
});

// Start Server
databaseReady.catch(err => {
 console.error('Database initialization failed:', err.stack || err);
});
app.listen(PORT, () => {
 console.log(`Server is running on http://localhost:${PORT}`);
});