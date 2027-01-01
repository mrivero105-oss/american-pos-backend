const { DataTypes } = require('sequelize');
const { sequelize } = require('../connection');

const Sale = sequelize.define('Sale', {
    id: { type: DataTypes.STRING, primaryKey: true },
    date: { type: DataTypes.STRING },
    total: { type: DataTypes.DECIMAL(20, 6) },
    paymentMethod: { type: DataTypes.STRING },
    paymentMethods: { type: DataTypes.JSONB },
    subtotal: { type: DataTypes.DECIMAL(20, 6) },
    tax: { type: DataTypes.DECIMAL(20, 6) },
    discount: { type: DataTypes.DECIMAL(20, 6) },
    customerId: { type: DataTypes.STRING },
    customerName: { type: DataTypes.STRING },
    userId: { type: DataTypes.STRING },
    companyId: { type: DataTypes.STRING },
    branchId: { type: DataTypes.STRING, allowNull: true },
    timestamp: { type: DataTypes.STRING },
    status: { type: DataTypes.STRING, defaultValue: 'completed' },
    exchangeRate: { type: DataTypes.DECIMAL(20, 6) },
    igtfAmount: { type: DataTypes.DECIMAL(20, 6), defaultValue: 0 },
    taxInfo: { type: DataTypes.JSONB },
    documentType: { type: DataTypes.STRING, defaultValue: 'factura' },
    paymentStatus: { type: DataTypes.STRING, defaultValue: 'paid' },
    registerId: { type: DataTypes.STRING, defaultValue: '1' },
    registerName: { type: DataTypes.STRING, defaultValue: 'Caja Principal' },
    cashShiftId: { type: DataTypes.STRING, allowNull: true },
    receivedAmount: { type: DataTypes.DECIMAL(20, 6), allowNull: true },
    changeAmount: { type: DataTypes.DECIMAL(20, 6), allowNull: true, defaultValue: 0 },
    changeBreakdown: { type: DataTypes.JSONB, allowNull: true },
    documentNumber: { type: DataTypes.STRING, allowNull: true },
    offlineDocumentNumber: { type: DataTypes.STRING, allowNull: true },
    cashierName: { type: DataTypes.STRING, allowNull: true },
    isService: { type: DataTypes.BOOLEAN, defaultValue: false },
    serviceOrderId: { type: DataTypes.STRING, allowNull: true },
    sriAccessKey: { type: DataTypes.STRING(49), allowNull: true },
    sriStatus: { type: DataTypes.STRING, defaultValue: 'none' }, // 'none', 'pending', 'authorized', 'rejected'
    sriAuthorizationDate: { type: DataTypes.STRING, allowNull: true },
    sriXmlUrl: { type: DataTypes.TEXT, allowNull: true },
    digitalProvider: { type: DataTypes.STRING(40), allowNull: true },
    digitalStatus: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'none' }, // 'none', 'pending', 'issued', 'annulled', 'error'
    digitalDocumentNumber: { type: DataTypes.STRING(32), allowNull: true },
    digitalControlNumber: { type: DataTypes.STRING(64), allowNull: true },
    digitalSerie: { type: DataTypes.STRING(24), allowNull: true, defaultValue: '' },
    digitalTransaccionId: { type: DataTypes.STRING(50), allowNull: true },
    digitalUrlConsulta: { type: DataTypes.TEXT, allowNull: true },
    digitalIssuedAt: { type: DataTypes.STRING(40), allowNull: true },
    digitalError: { type: DataTypes.TEXT, allowNull: true },
    promoDiscount: { type: DataTypes.DECIMAL(20, 6), defaultValue: 0 },
    appliedPromotions: { type: DataTypes.JSONB, defaultValue: [] }
});

module.exports = Sale;
