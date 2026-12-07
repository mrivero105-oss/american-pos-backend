import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

process.env.NODE_ENV = 'test';
process.env.ISAAC_TEST_ISOLATED = '1';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-initial-admin-setup-only-0123456789';

const express = require('express');
const bcrypt = require('bcryptjs');
const { User } = require('../database/models');
const { sequelize } = require('../database/connection');
const authRoutes = require('../routes/auth');

function requestJson(server, method, urlPath, { body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const addr = server.address();
        const payload = body ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: '127.0.0.1',
            port: addr.port,
            path: urlPath,
            method,
            headers: {
                'Content-Type': 'application/json',
                'Connection': 'close',
                ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
                ...headers
            }
        }, (res) => {
            let raw = '';
            res.on('data', (d) => { raw += d.toString(); });
            res.on('end', () => {
                try {
                    resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : {} });
                } catch {
                    resolve({ status: res.statusCode, data: raw });
                }
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

test('Asistente de primer Administrador: status, bloqueo remoto 403, creación atómica 201 y cierre permanente 409', async () => {
    const origCount = User.count;
    const origCreate = User.create;
    const origTx = sequelize.transaction;
    const origQuery = sequelize.query;

    const fakeUsers = [];
    let simulateRemoteIp = false;

    User.count = async () => fakeUsers.length;
    User.create = async (record) => {
        fakeUsers.push(record);
        return record;
    };
    sequelize.transaction = async (cb) => cb({ fake: true });
    sequelize.query = async () => [[], {}];

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        if (simulateRemoteIp) {
            Object.defineProperty(req, 'ip', { value: '192.168.1.99', configurable: true });
            Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.1.99', configurable: true });
        }
        next();
    });
    app.use('/auth', authRoutes);

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
        // 1. Con 0 usuarios, setup-status devuelve needsInitialSetup: true
        const st1 = await requestJson(server, 'GET', '/auth/setup-status');
        assert.equal(st1.status, 200);
        assert.equal(st1.data.needsInitialSetup, true);
        assert.equal(st1.data.allowedFromHere, true);

        // 2. Desde IP remota (no loopback), debe bloquear con 403
        simulateRemoteIp = true;
        const remoteTry = await requestJson(server, 'POST', '/auth/setup-initial-admin', {
            body: { name: 'Atacante Remoto', username: 'hacker', password: 'Password123!' }
        });
        assert.equal(remoteTry.status, 403);
        assert.equal(fakeUsers.length, 0);
        simulateRemoteIp = false;

        // 3. Validación Zod: contraseña corta (<6) rechazada con 400
        const shortPwd = await requestJson(server, 'POST', '/auth/setup-initial-admin', {
            body: { name: 'Dueño', username: 'admin', password: '123' }
        });
        assert.equal(shortPwd.status, 400);
        assert.equal(fakeUsers.length, 0);

        // 4. Desde equipo local (127.0.0.1), crea el primer superadmin con hash bcrypt válido
        const createOk = await requestJson(server, 'POST', '/auth/setup-initial-admin', {
            body: { name: 'Manuel Rivero', username: 'ManuelAdmin', password: 'MiClaveSegura2026!' }
        });
        assert.equal(createOk.status, 201);
        assert.equal(createOk.data.success, true);
        assert.equal(createOk.data.username, 'manueladmin');
        assert.equal(createOk.data.role, 'superadmin');
        assert.equal(fakeUsers.length, 1);
        assert.equal(fakeUsers[0].username, 'manueladmin');
        assert.equal(fakeUsers[0].role, 'superadmin');
        assert.equal(await bcrypt.compare('MiClaveSegura2026!', fakeUsers[0].password), true);

        // 5. Segundo intento debe quedar bloqueado permanentemente con HTTP 409
        const secondTry = await requestJson(server, 'POST', '/auth/setup-initial-admin', {
            body: { name: 'Otro Admin', username: 'otroadmin', password: 'OtraClave2026!' }
        });
        assert.equal(secondTry.status, 409);
        assert.equal(fakeUsers.length, 1);

        // 6. setup-status ahora devuelve needsInitialSetup: false
        const st2 = await requestJson(server, 'GET', '/auth/setup-status');
        assert.equal(st2.status, 200);
        assert.equal(st2.data.needsInitialSetup, false);
    } finally {
        server.close();
        User.count = origCount;
        User.create = origCreate;
        sequelize.transaction = origTx;
        sequelize.query = origQuery;
    }
});
