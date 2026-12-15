const { DataTypes } = require('sequelize');
const { sequelize } = require('../connection');
const precision = require('../../utils/precision');

const Quotation = sequelize.define('Quotation', {
    id: { type: DataTypes.STRING, primaryKey: true },
    quotationNumber: { type: DataTypes.STRING, allowNull: true },
    customerId: { type: DataTypes.STRING, allowNull: true },
    customerName: { type: DataTypes.STRING, allowNull: true },
    customerDocument: { type: DataTypes.STRING, allowNull: true },
    customerPhone: { type: DataTypes.STRING, allowNull: true },
    customerEmail: { type: DataTypes.STRING, allowNull: true },
    projectName: { type: DataTypes.STRING, allowNull: true },
    userId: { type: DataTypes.STRING },
    companyId: { type: DataTypes.STRING },
    branchId: { type: DataTypes.STRING, allowNull: true },
    date: { type: DataTypes.STRING },
    subtotal: {
        type: DataTypes.DECIMAL(20, 6),
        defaultValue: 0,
        get() {
            const val = this.getDataValue('subtotal');
            return val === null || val === undefined ? 0 : precision.cleanDecimal(val);
        }
    },
    tax: {
        type: DataTypes.DECIMAL(20, 6),
        defaultValue: 0,
        get() {
            const val = this.getDataValue('tax');
            return val === null || val === undefined ? 0 : precision.cleanDecimal(val);
        }
    },
    discount: {
        type: DataTypes.DECIMAL(20, 6),
        defaultValue: 0,
        get() {
            const val = this.getDataValue('discount');
            return val === null || val === undefined ? 0 : precision.cleanDecimal(val);
        }
    },
    total: {
        type: DataTypes.DECIMAL(20, 6),
        defaultValue: 0,
        get() {
            const val = this.getDataValue('total');
            return val === null || val === undefined ? 0 : precision.cleanDecimal(val);
        }
    },
    exchangeRate: {
        type: DataTypes.DECIMAL(20, 6),
        allowNull: true,
        get() {
            const val = this.getDataValue('exchangeRate');
            return val === null || val === undefined ? null : precision.cleanDecimal(val);
        }
    },
    currency: { type: DataTypes.STRING, defaultValue: 'USD' },
    paymentTerms: { type: DataTypes.STRING, allowNull: true },
    items: { type: DataTypes.JSONB },
    notes: { type: DataTypes.TEXT },
    status: { type: DataTypes.STRING, defaultValue: 'pending' },
    validUntil: { type: DataTypes.STRING, allowNull: true },
    expiresAt: { type: DataTypes.STRING, allowNull: true },
    convertedSaleId: { type: DataTypes.STRING, allowNull: true }
});

module.exports = Quotation;
