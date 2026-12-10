package com.photo2pdf.app;

import com.getcapacitor.BridgeActivity;
import com.photo2pdf.app.plugins.PdfSaverPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        registerPlugin(PdfSaverPlugin.class);
    }
}
