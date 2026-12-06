/**
 * Stub ligero de @zxing/library exclusivo para el build nativo móvil (dist-mobile/).
 * En Android nativo el escaneo de códigos de barras/QR corre 100% en CameraX + Play Services ML Kit
 * (y en navegadores modernos con la API nativa BarcodeDetector), evitando empaquetar 443 KB de ZXing JS.
 * Exporta los símbolos referenciados por MobileBarcodeScannerModal para fallar de forma limpia y tipada
 * (nunca TypeError por undefined) si en un dispositivo sin GMS tampoco existe BarcodeDetector.
 */
export const IS_ZXING_MOBILE_STUB = true;

export const DecodeHintType = Object.freeze({
  POSSIBLE_FORMATS: 'POSSIBLE_FORMATS',
  TRY_HARDER: 'TRY_HARDER'
});

export const BarcodeFormat = Object.freeze({
  EAN_13: 'EAN_13',
  EAN_8: 'EAN_8',
  CODE_128: 'CODE_128',
  CODE_39: 'CODE_39',
  CODE_93: 'CODE_93',
  UPC_A: 'UPC_A',
  UPC_E: 'UPC_E',
  ITF: 'ITF',
  QR_CODE: 'QR_CODE',
  DATA_MATRIX: 'DATA_MATRIX'
});

export class NotFoundException extends Error {
  constructor(message = 'No barcode detected') {
    super(message);
    this.name = 'NotFoundException';
  }
}

export class RGBLuminanceSource {
  constructor(data, width, height) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

export class HybridBinarizer {
  constructor(source) {
    this.source = source;
  }
}

export class BinaryBitmap {
  constructor(binarizer) {
    this.binarizer = binarizer;
  }
}

export class MultiFormatReader {
  setHints() {}
  decode() {
    throw new NotFoundException('ZXing software fallback no incluido en build móvil nativo.');
  }
  reset() {}
}

export class BrowserMultiFormatReader {
  decodeFromVideoDevice() {
    return Promise.reject(new Error('Escáner ZXing deshabilitado en build móvil nativo; usa CameraX/ML Kit o BarcodeDetector.'));
  }
  reset() {}
}

export default {
  IS_ZXING_MOBILE_STUB,
  DecodeHintType,
  BarcodeFormat,
  MultiFormatReader,
  RGBLuminanceSource,
  HybridBinarizer,
  BinaryBitmap,
  BrowserMultiFormatReader,
  NotFoundException
};
