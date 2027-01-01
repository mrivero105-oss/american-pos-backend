/**
 * Contratos TypeScript compartidos para DTOs críticos de Isaac POS (Desktop + Android).
 * Base para migración gradual sin alterar el bundle runtime en JavaScript.
 */

export type CurrencyMode = 'USD' | 'VES' | 'BOTH' | 'SINGLE';
export type TaxStatus = 'gravable' | 'exento';
export type SaleDocumentType = 'factura' | 'nota_entrega' | 'preventa' | 'cotizacion';
export type SaleStatus = 'completed' | 'pending' | 'pending_sync' | 'cancelled' | 'refunded';

export interface ProductPresentationDTO {
  id: string;
  productId: string;
  name: string;
  barcode?: string | null;
  factorConversion: number;
  price: number;
  cost?: number;
  marginTarget?: number;
  isDefaultPurchase?: boolean;
  orderIndex?: number;
}

export interface ProductDTO {
  id: string;
  companyId: string;
  name: string;
  barcode?: string | null;
  bulkBarcode?: string | null;
  midBulkBarcode?: string | null;
  sku?: string | null;
  brand?: string | null;
  location?: string | null;
  specs?: string | null;
  category?: string | null;
  price: number;
  priceBs?: number;
  cost?: number;
  margin?: number;
  taxStatus: TaxStatus;
  stockQuantity: number;
  stock?: number;
  stockUnit?: string;
  isFractional?: boolean;
  isSoldByWeight?: boolean;
  unitsPerBulk?: number;
  unitsPerMidBulk?: number;
  status?: 'active' | 'inactive';
  Presentations?: ProductPresentationDTO[];
}

export interface PriceListItemDTO {
  id?: string;
  priceListId: string;
  productId: string;
  companyId: string;
  minQuantity: number;
  price: number;
}

export interface PriceListDTO {
  id: string;
  companyId: string;
  code: string;
  name: string;
  type: 'PERCENTAGE' | 'FIXED';
  percentageAdjustment: number;
  currency: string;
  isDefault?: boolean;
  isActive?: boolean;
  ProductPrices?: PriceListItemDTO[];
}

export interface SaleItemDTO {
  id?: number | string;
  saleId?: string;
  productId?: string | null;
  name: string;
  quantity: number;
  price: number;
  cost?: number;
  subtotal: number;
  category?: string;
  stockUnit?: string;
  presentationId?: string | null;
  presentationName?: string | null;
  factorConversion?: number;
  isBulk?: boolean;
  isMidBulk?: boolean;
  batchNumber?: string | null;
  expirationDate?: string | null;
  taxStatus?: TaxStatus;
  promoDiscount?: number;
}

export interface PaymentEntryDTO {
  method: string;
  currency: 'USD' | 'VES' | 'USDT' | 'EUR';
  amount: number;
  reference?: string;
}

export interface SaleDTO {
  id: string;
  companyId: string;
  userId?: string;
  cashShiftId?: string | null;
  registerId?: string;
  documentNumber?: string;
  documentType: SaleDocumentType;
  status: SaleStatus;
  date: string;
  customerId?: string | null;
  customerName?: string;
  customerDocument?: string;
  priceListId?: string | null;
  currencyMode?: CurrencyMode;
  exchangeRate: number;
  subtotal: number;
  discount?: number;
  tax: number;
  igtf?: number;
  total: number;
  totalBS?: number;
  paymentMethod: string;
  paymentMethods?: PaymentEntryDTO[];
  notes?: string;
  SaleItems?: SaleItemDTO[];
  items?: SaleItemDTO[];
}

export interface QuotationDTO {
  id: string;
  companyId: string;
  quotationNumber: string;
  customerId?: string | null;
  customerName: string;
  customerDocument?: string;
  customerPhone?: string;
  projectName?: string;
  paymentTerms?: string;
  notes?: string;
  status: 'pending' | 'converted' | 'expired' | 'cancelled';
  date: string;
  validUntil?: string;
  exchangeRate: number;
  subtotal: number;
  tax: number;
  discountPercent?: number;
  total: number;
  items: SaleItemDTO[];
}

export interface CashShiftDTO {
  id: string;
  companyId: string;
  userId: string;
  userName?: string;
  registerId: string;
  registerName?: string;
  status: 'open' | 'closed';
  openedAt: string;
  closedAt?: string | null;
  initialAmount: number;
  expectedAmount?: number;
  finalAmount?: number;
  difference?: number;
  exchangeRateAtClose?: number;
}
