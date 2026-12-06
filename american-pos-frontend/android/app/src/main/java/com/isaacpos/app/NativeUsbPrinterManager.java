package com.isaacpos.app;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.util.Base64;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.util.HashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Manager de impresión térmica directa por cable USB-OTG (ESC/POS sobre UsbManager Bulk OUT).
 */
final class NativeUsbPrinterManager {

    private static final String ACTION_USB_PERMISSION = "com.isaacpos.app.USB_PRINTER_PERMISSION";
    private static final int USB_TRANSFER_TIMEOUT_MS = 4500;
    private static final int USB_PERMISSION_TIMEOUT_MS = 18000;
    private static final int USB_CHUNK_MAX_BYTES = 4096;

    private final Context appContext;
    private final ExecutorService usbExecutor = Executors.newSingleThreadExecutor();
    private final Object usbLock = new Object();

    NativeUsbPrinterManager(Context context) {
        this.appContext = context.getApplicationContext();
    }

    private UsbManager getUsbManager() {
        try {
            return (UsbManager) appContext.getSystemService(Context.USB_SERVICE);
        } catch (Exception e) {
            return null;
        }
    }

    private static final class UsbTarget {
        final UsbInterface usbInterface;
        final UsbEndpoint bulkOutEndpoint;

        UsbTarget(UsbInterface usbInterface, UsbEndpoint bulkOutEndpoint) {
            this.usbInterface = usbInterface;
            this.bulkOutEndpoint = bulkOutEndpoint;
        }
    }

    private static UsbTarget findBulkOutTarget(UsbDevice device) {
        if (device == null) return null;
        UsbTarget fallback = null;
        int count = device.getInterfaceCount();
        for (int i = 0; i < count; i++) {
            UsbInterface intf = device.getInterface(i);
            if (intf == null) continue;
            int intfClass = intf.getInterfaceClass();
            UsbEndpoint bulkOut = null;
            for (int e = 0; e < intf.getEndpointCount(); e++) {
                UsbEndpoint ep = intf.getEndpoint(e);
                if (ep != null
                        && ep.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK
                        && ep.getDirection() == UsbConstants.USB_DIR_OUT) {
                    bulkOut = ep;
                    break;
                }
            }
            if (bulkOut == null) continue;
            if (intfClass == UsbConstants.USB_CLASS_PRINTER) {
                return new UsbTarget(intf, bulkOut);
            }
            if (fallback == null && (intfClass == UsbConstants.USB_CLASS_CDC_DATA
                    || intfClass == UsbConstants.USB_CLASS_COMM
                    || intfClass == UsbConstants.USB_CLASS_VENDOR_SPEC)) {
                fallback = new UsbTarget(intf, bulkOut);
            }
        }
        return fallback;
    }

    void listUsbPrinters(PluginCall call) {
        UsbManager usbManager = getUsbManager();
        if (usbManager == null) {
            call.reject("USB Host (OTG) no está soportado en este dispositivo Android.");
            return;
        }
        try {
            HashMap<String, UsbDevice> deviceList = usbManager.getDeviceList();
            JSArray arr = new JSArray();
            if (deviceList != null) {
                for (UsbDevice dev : deviceList.values()) {
                    UsbTarget target = findBulkOutTarget(dev);
                    if (target == null) continue;
                    JSObject item = new JSObject();
                    item.put("deviceName", dev.getDeviceName());
                    item.put("vendorId", dev.getVendorId());
                    item.put("productId", dev.getProductId());
                    String product = dev.getProductName();
                    String mfg = dev.getManufacturerName();
                    String displayName = (product != null && !product.trim().isEmpty())
                        ? product.trim()
                        : ((mfg != null && !mfg.trim().isEmpty()) ? mfg.trim() + " USB" : "Impresora USB OTG");
                    item.put("name", displayName);
                    item.put("manufacturer", mfg != null ? mfg : "");
                    item.put("isPrinterClass", target.usbInterface.getInterfaceClass() == UsbConstants.USB_CLASS_PRINTER);
                    item.put("hasPermission", usbManager.hasPermission(dev));
                    arr.put(item);
                }
            }
            JSObject res = new JSObject();
            res.put("printers", arr);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("Error listando impresoras USB-OTG: " + e.getMessage());
        }
    }

    private UsbDevice resolveTargetDevice(UsbManager usbManager, String deviceName, int vendorId, int productId) {
        HashMap<String, UsbDevice> map = usbManager.getDeviceList();
        if (map == null || map.isEmpty()) return null;

        if (deviceName != null && !deviceName.trim().isEmpty()) {
            UsbDevice exact = map.get(deviceName.trim());
            if (exact != null && findBulkOutTarget(exact) != null) return exact;
        }

        if (vendorId > 0 && productId > 0) {
            for (UsbDevice dev : map.values()) {
                if (dev.getVendorId() == vendorId && dev.getProductId() == productId && findBulkOutTarget(dev) != null) {
                    return dev;
                }
            }
        }

        UsbDevice fallback = null;
        for (UsbDevice dev : map.values()) {
            UsbTarget target = findBulkOutTarget(dev);
            if (target == null) continue;
            if (target.usbInterface.getInterfaceClass() == UsbConstants.USB_CLASS_PRINTER) {
                return dev;
            }
            if (fallback == null) fallback = dev;
        }
        return fallback;
    }

    private boolean ensureUsbPermission(UsbManager usbManager, UsbDevice device) throws InterruptedException {
        if (usbManager.hasPermission(device)) return true;

        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicBoolean granted = new AtomicBoolean(false);

        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (!ACTION_USB_PERMISSION.equals(intent.getAction())) return;
                UsbDevice extraDev = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice.class)
                    : intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
                if (extraDev == null || extraDev.getDeviceId() == device.getDeviceId()) {
                    granted.set(intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false));
                    latch.countDown();
                }
            }
        };

        IntentFilter filter = new IntentFilter(ACTION_USB_PERMISSION);
        ContextCompat.registerReceiver(appContext, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);

        try {
            Intent permIntent = new Intent(ACTION_USB_PERMISSION);
            permIntent.setPackage(appContext.getPackageName());
            int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                ? (PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE)
                : PendingIntent.FLAG_UPDATE_CURRENT;
            PendingIntent pendingIntent = PendingIntent.getBroadcast(appContext, 0, permIntent, flags);
            usbManager.requestPermission(device, pendingIntent);
            latch.await(USB_PERMISSION_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            return granted.get() || usbManager.hasPermission(device);
        } finally {
            try { appContext.unregisterReceiver(receiver); } catch (Exception ignored) {}
        }
    }

    void printUsb(PluginCall call) {
        final String base64Data = call.getString("data");
        if (base64Data == null || base64Data.isEmpty()) {
            call.reject("No se proporcionaron datos para imprimir por USB-OTG.");
            return;
        }
        final UsbManager usbManager = getUsbManager();
        if (usbManager == null) {
            call.reject("USB Host (OTG) no está disponible en este dispositivo.");
            return;
        }

        final String deviceName = call.getString("deviceName", "");
        final int vendorId = call.getInt("vendorId", 0);
        final int productId = call.getInt("productId", 0);

        usbExecutor.execute(() -> {
            synchronized (usbLock) {
                UsbDeviceConnection connection = null;
                UsbInterface claimedIntf = null;
                try {
                    UsbDevice device = resolveTargetDevice(usbManager, deviceName, vendorId, productId);
                    if (device == null) {
                        call.reject("No se encontró ninguna impresora térmica conectada por cable USB-OTG.");
                        return;
                    }
                    UsbTarget target = findBulkOutTarget(device);
                    if (target == null) {
                        call.reject("El dispositivo USB conectado no expone un canal de impresión térmica Bulk OUT.");
                        return;
                    }
                    if (!ensureUsbPermission(usbManager, device)) {
                        call.reject("Permiso USB-OTG denegado por el usuario para la impresora.");
                        return;
                    }

                    byte[] payload = Base64.decode(base64Data, Base64.DEFAULT);
                    connection = usbManager.openDevice(device);
                    if (connection == null) {
                        call.reject("No se pudo abrir la conexión USB-OTG con la impresora.");
                        return;
                    }
                    if (!connection.claimInterface(target.usbInterface, true)) {
                        call.reject("No se pudo reclamar la interfaz USB de la impresora.");
                        return;
                    }
                    claimedIntf = target.usbInterface;

                    int maxPacket = Math.max(64, Math.min(USB_CHUNK_MAX_BYTES, target.bulkOutEndpoint.getMaxPacketSize() * 16));
                    int offset = 0;
                    while (offset < payload.length) {
                        int len = Math.min(maxPacket, payload.length - offset);
                        byte[] chunk = new byte[len];
                        System.arraycopy(payload, offset, chunk, 0, len);
                        int transferred = 0;
                        for (int attempt = 0; attempt < 3; attempt++) {
                            transferred = connection.bulkTransfer(target.bulkOutEndpoint, chunk, len, USB_TRANSFER_TIMEOUT_MS);
                            if (transferred != 0) break;
                            try { Thread.sleep(30L); } catch (InterruptedException ignored) {}
                        }
                        if (transferred <= 0) {
                            throw new Exception("Fallo en transferencia USB bulkTransfer (byte " + offset + ", resultado=" + transferred + ")");
                        }
                        offset += transferred;
                    }

                    JSObject res = new JSObject();
                    res.put("success", true);
                    res.put("printedBytes", payload.length);
                    res.put("transport", "USB_OTG");
                    res.put("deviceName", device.getDeviceName());
                    call.resolve(res);
                } catch (Exception e) {
                    call.reject("Error imprimiendo por USB-OTG: " + e.getMessage());
                } finally {
                    if (connection != null) {
                        if (claimedIntf != null) {
                            try { connection.releaseInterface(claimedIntf); } catch (Exception ignored) {}
                        }
                        try { connection.close(); } catch (Exception ignored) {}
                    }
                }
            }
        });
    }

    void shutdown() {
        try {
            usbExecutor.shutdownNow();
        } catch (Exception ignored) {}
    }
}
