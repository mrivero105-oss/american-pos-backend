import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const backendRoot = path.resolve(import.meta.dirname, '..');

test('P1-A1: AccountingEngineService.generateSaleEntry aplica appliedAmount y descuenta vuelto de Caja sin distorsionar Bancos', async () => {
    const AccountingEngineService = require(path.join(backendRoot, 'services/AccountingEngineService'));
    const origFind = AccountingEngineService.findAccountByCode;
    const origCreate = AccountingEngineService.createEntry;

    const fakeAccounts = {
        '1.1.1.01.001': { id: 'acc-caja', code: '1.1.1.01.001', name: 'Caja' },
        '1.1.1.02.001': { id: 'acc-banco', code: '1.1.1.02.001', name: 'Bancos' },
        '1.1.2.01.001': { id: 'acc-cxc', code: '1.1.2.01.001', name: 'CxC' },
        '4.1.1.01.001': { id: 'acc-ventas', code: '4.1.1.01.001', name: 'Ventas' },
        '2.1.2.01.001': { id: 'acc-iva', code: '2.1.2.01.001', name: 'IVA' },
        '2.1.2.04.001': { id: 'acc-igtf', code: '2.1.2.04.001', name: 'IGTF' },
        '4.1.2.01.001': { id: 'acc-desc', code: '4.1.2.01.001', name: 'Descuentos' },
        '5.1.1.01.001': { id: 'acc-cmv', code: '5.1.1.01.001', name: 'CMV' },
        '1.1.3.01.001': { id: 'acc-inv', code: '1.1.3.01.001', name: 'Inventario' }
    };

    let capturedEntry = null;
    AccountingEngineService.findAccountByCode = async (code) => fakeAccounts[code] || null;
    AccountingEngineService.createEntry = async (payload) => {
        capturedEntry = payload;
        return payload;
    };

    try {
        // Venta $100: pagada con $50 Tarjeta (Banco) + $100 billete Efectivo (vuelto $50 en efectivo)
        await AccountingEngineService.generateSaleEntry({
            id: 'sale-mixed-change-1',
            invoiceNumber: 'FAC-100',
            total: 100,
            tax: 0,
            discount: 0,
            promoDiscount: 0,
            igtfAmount: 0,
            exchangeRate: 50,
            paymentMethod: 'mixed',
            paymentMethods: [
                { method: 'card', amount: 50, currency: 'USD' },
                { method: 'cash_usd', amount: 100, currency: 'USD' }
            ]
        }, '2', {});

        assert.ok(capturedEntry);
        const cajaLine = capturedEntry.lines.find((l) => l.accountId === 'acc-caja');
        const bancoLine = capturedEntry.lines.find((l) => l.accountId === 'acc-banco');
        assert.equal(bancoLine?.debit, 50, 'Bancos debe recibir $50.00 exactos, sin diluirse por el vuelto en efectivo');
        assert.equal(cajaLine?.debit, 50, 'Caja debe recibir $50.00 netos tras descontar los $50 de vuelto');
    } finally {
        AccountingEngineService.findAccountByCode = origFind;
        AccountingEngineService.createEntry = origCreate;
    }
});

test('P1-A2: Contabilidad NIIF genera asiento en abonos CxC y reversa gastos en edición/eliminación', async () => {
    const AccountingEngineService = require(path.join(backendRoot, 'services/AccountingEngineService'));
    const origFind = AccountingEngineService.findAccountByCode;
    const origCreate = AccountingEngineService.createEntry;

    const fakeAccounts = {
        '1.1.1.01.001': { id: 'acc-caja', code: '1.1.1.01.001' },
        '1.1.1.02.001': { id: 'acc-banco', code: '1.1.1.02.001' },
        '1.1.2.01.001': { id: 'acc-cxc', code: '1.1.2.01.001' }
    };

    let capturedCxc = null;
    AccountingEngineService.findAccountByCode = async (code) => fakeAccounts[code] || null;
    AccountingEngineService.createEntry = async (payload) => {
        capturedCxc = payload;
        return payload;
    };

    try {
        await AccountingEngineService.generateCustomerPaymentEntry({
            id: 'pay-cxc-1',
            customerName: 'Cliente Prueba',
            amountUsd: 45.5,
            method: 'zelle',
            exchangeRate: 50
        }, '2', {});

        assert.ok(capturedCxc);
        assert.equal(capturedCxc.referenceType, 'CUSTOMER_PAYMENT');
        assert.equal(capturedCxc.lines.find((l) => l.accountId === 'acc-banco')?.debit, 45.5);
        assert.equal(capturedCxc.lines.find((l) => l.accountId === 'acc-cxc')?.credit, 45.5);
    } finally {
        AccountingEngineService.findAccountByCode = origFind;
        AccountingEngineService.createEntry = origCreate;
    }

    const custSrc = fs.readFileSync(path.join(backendRoot, 'services/CustomerService.js'), 'utf8');
    assert.match(custSrc, /AccountingEngineService\.generateCustomerPaymentEntry\(/);

    const expSrc = fs.readFileSync(path.join(backendRoot, 'services/ExpenseService.js'), 'utf8');
    assert.match(expSrc, /reverseEntriesByReference\('EXPENSE', id, companyId, 'Actualización de gasto'/);
    assert.match(expSrc, /reverseEntriesByReference\('EXPENSE', id, companyId, 'Eliminación de gasto'/);
});

test('P1-A3: Anti mass-assignment en CustomerService y SupplierService', () => {
    const SupplierService = require(path.join(backendRoot, 'services/SupplierService'));
    const picked = SupplierService._pickSupplierFields({
        id: 'evil-id',
        companyId: 'other-tenant',
        creditBalance: 99999,
        userId: 'hacker',
        name: 'Distribuidora Legal',
        rif: 'J-12345678-9',
        phone: '0414-0000000'
    });
    assert.equal(picked.id, undefined);
    assert.equal(picked.companyId, undefined);
    assert.equal(picked.creditBalance, undefined);
    assert.equal(picked.userId, undefined);
    assert.equal(picked.name, 'Distribuidora Legal');
    assert.equal(picked.rif, 'J-12345678-9');

    const custSrc = fs.readFileSync(path.join(backendRoot, 'services/CustomerService.js'), 'utf8');
    assert.match(custSrc, /if \(isPrivilegedCustomerEditor\)/);
});

test('P1-A4: SupervisorApproval con expiresAt obligatorio, binding de performedBy, mid en /auth/me y tope promoDiscount', () => {
    const authSvcSrc = fs.readFileSync(path.join(backendRoot, 'services/AuthorizationService.js'), 'utf8');
    assert.match(authSvcSrc, /expiresAt:\s*new Date\(approvalNow\.getTime\(\)\s*\+\s*safeTtlMs\)/);

    const authMwSrc = fs.readFileSync(path.join(backendRoot, 'middleware/auth.js'), 'utf8');
    assert.match(authMwSrc, /const isBoundToCaller = !approval\?\.performedBy/);

    const authRouteSrc = fs.readFileSync(path.join(backendRoot, 'routes/auth.js'), 'utf8');
    assert.match(authRouteSrc, /if \(req\.user\.mid\)/);

    const saleSrc = fs.readFileSync(path.join(backendRoot, 'services/SaleService.js'), 'utf8');
    assert.match(saleSrc, /precision\.add\(discountValue, unverifiedPromoExcess\) > \(serverCalculatedSubtotal \* 0\.10\)/);
    assert.match(saleSrc, /Esta aprobación de supervisor fue emitida para otro operador/);
});

test('P1-A5: Idempotencia con detección de conflicto 409, shutdown graceful, WhatsApp rate-limit/SSRF y NSIS /SD', () => {
    const idemSrc = fs.readFileSync(path.join(backendRoot, 'middleware/idempotency.js'), 'utf8');
    assert.match(idemSrc, /idempotency_key_conflict/);
    assert.match(idemSrc, /storedMethod !== method/);

    const salesRouteSrc = fs.readFileSync(path.join(backendRoot, 'routes/sales.js'), 'utf8');
    assert.match(salesRouteSrc, /router\.post\('\/', idempotencyMiddleware, validate\(saleSchema\)/);

    const custRouteSrc = fs.readFileSync(path.join(backendRoot, 'routes/customers.js'), 'utf8');
    assert.match(custRouteSrc, /router\.post\('\/:id\/payment',[^\n]+idempotencyMiddleware/);

    const supRouteSrc = fs.readFileSync(path.join(backendRoot, 'routes/suppliers.js'), 'utf8');
    assert.match(supRouteSrc, /router\.post\('\/:id\/payment', idempotencyMiddleware, validate\(supplierPaymentSchema\)/);

    const indexSrc = fs.readFileSync(path.join(backendRoot, 'index.js'), 'utf8');
    assert.ok(
        indexSrc.indexOf('sObj.server.close(') < indexSrc.indexOf('sObj.server.closeAllConnections()'),
        'index.js debe drenar server.close() antes de closeAllConnections()'
    );

    const waSrc = fs.readFileSync(path.join(backendRoot, 'services/whatsappWorker.js'), 'utf8');
    assert.match(waSrc, /_isSenderRateLimited\(senderChat\)/);
    assert.match(waSrc, /_resolveSafeLocalMediaPath\(mediaPath\)/);
    assert.match(waSrc, /fetchSafeImageBuffer\(mediaUrl/);
    assert.doesNotMatch(waSrc, /MessageMedia\.fromUrl\(/);

    const nsisSrc = fs.readFileSync(path.join(backendRoot, 'build/installer_modern.nsh'), 'utf8');
    assert.match(nsisSrc, /IfSilent config_done 0/);
    assert.match(nsisSrc, /\/SD IDYES/);
});
