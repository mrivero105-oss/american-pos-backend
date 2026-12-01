/**
 * Stub ligero de @zxing/library exclusivo para el build nativo móvil (dist-mobile/).
 * En Android nativo el escaneo de códigos de barras/QR corre 100% en CameraX + Play Services ML Kit
 * (y en navegadores modernos con la API nativa BarcodeDetector), evitando empaquetar 443 KB de ZXing JS.
 */
export class NotFoundException extends Error {
  constructor(message = 'No barcode detected') {
    super(message);
    this.name = 'NotFoundException';
  }
}

export class BrowserMultiFormatReader {
  decodeFromVideoDevice() {
    return Promise.reject(new Error('Escáner ZXing deshabilitado en build móvil nativo; usa CameraX/ML Kit o BarcodeDetector.'));
  }
  reset() {}
}

export default {
  BrowserMultiFormatReader,
  NotFoundException
};
