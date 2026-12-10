package com.photo2pdf.app.plugins;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import android.webkit.MimeTypeMap;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

@CapacitorPlugin(name = "PdfSaver")
public class PdfSaverPlugin extends Plugin {

    private static final int REQ_CREATE_DOC = 4321;
    private PluginCall pendingCall;
    private String pendingBase64;

    /**
     * 打开系统"保存到文件"界面，让用户自行选择保存位置与文件名。
     */
    @PluginMethod
    public void savePdf(PluginCall call) {
        String fileName = call.getString("fileName", "我的PDF.pdf");
        String data = call.getString("data", "");
        if (data == null || data.isEmpty()) {
            call.reject("PDF 数据为空");
            return;
        }
        this.pendingCall = call;
        this.pendingBase64 = data;

        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.setType("application/pdf");
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.putExtra(Intent.EXTRA_TITLE, fileName);
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            // 部分机型可指定默认目录，用户仍可自由切换
        }
        startActivityForResult(call, intent, "handleSaveResult");
    }

    /**
     * 把 PDF 写入缓存目录，并调起系统分享（微信、QQ 等）。
     */
    @PluginMethod
    public void sharePdfFile(PluginCall call) {
        String fileName = call.getString("fileName", "扫描件.pdf");
        String data = call.getString("data", "");
        if (data == null || data.isEmpty()) { call.reject("PDF 数据为空"); return; }
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            File dir = new File(getContext().getCacheDir(), "share");
            if (!dir.exists()) dir.mkdirs();
            File file = new File(dir, fileName);
            FileOutputStream fos = new FileOutputStream(file);
            fos.write(bytes);
            fos.flush();
            fos.close();

            Uri uri = androidx.core.content.FileProvider.getUriForFile(
                    getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("application/pdf");
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.putExtra(Intent.EXTRA_SUBJECT, fileName);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            Intent chooser = Intent.createChooser(send, "发送到应用（微信 / QQ 等）");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(chooser);
            call.resolve();
        } catch (Exception e) {
            call.reject("无法分享 PDF: " + e.getMessage());
        }
    }

    /**
     * 把 PDF 写入缓存目录，并用系统阅读器打开查看。
     */
    @PluginMethod
    public void openPdf(PluginCall call) {
        String fileName = call.getString("fileName", "扫描件.pdf");
        String data = call.getString("data", "");
        if (data == null || data.isEmpty()) { call.reject("PDF 数据为空"); return; }
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            File dir = new File(getContext().getCacheDir(), "preview");
            if (!dir.exists()) dir.mkdirs();
            File file = new File(dir, fileName);
            FileOutputStream fos = new FileOutputStream(file);
            fos.write(bytes);
            fos.flush();
            fos.close();

            Uri uri = androidx.core.content.FileProvider.getUriForFile(
                    getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/pdf");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);

            JSObject ret = new JSObject();
            ret.put("uri", uri.toString());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("无法打开 PDF: " + e.getMessage());
        }
    }

    @ActivityCallback
    private void handleSaveResult(PluginCall call, Intent result) {
        if (pendingCall == null) return;
        PluginCall cb = pendingCall;
        pendingCall = null;
        if (result == null || result.getData() == null) {
            cb.reject("用户取消了保存");
            return;
        }
        Uri uri = result.getData();
        try {
            byte[] bytes = Base64.decode(pendingBase64, Base64.DEFAULT);
            OutputStream os = getContext().getContentResolver().openOutputStream(uri);
            if (os == null) { cb.reject("无法写入所选位置"); return; }
            os.write(bytes);
            os.flush();
            os.close();
            JSObject ret = new JSObject();
            ret.put("uri", uri.toString());
            cb.resolve(ret);
        } catch (Exception e) {
            cb.reject("保存失败: " + e.getMessage());
        } finally {
            pendingBase64 = null;
        }
    }
}
