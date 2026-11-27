package com.speechtrainerai.siwc;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;

public final class SiwcModule extends ReactContextBaseJavaModule {
    private final SiwcOAuthManager oauthManager;

    SiwcModule(ReactApplicationContext context) {
        super(context);
        oauthManager = new SiwcOAuthManager(context);
    }

    @Override public String getName() { return "SiwcModule"; }

    @ReactMethod
    public void signIn(Promise promise) {
        oauthManager.signIn(getCurrentActivity(), promise);
    }

    @ReactMethod
    public void getConnectionStatus(Promise promise) {
        try {
            WritableMap status = oauthManager.getConnectionStatus();
            promise.resolve(status);
        } catch (Exception e) {
            promise.reject(SiwcModels.STORAGE_ERROR, "Could not read the SIWC connection state.");
        }
    }

    @ReactMethod
    public void signOut(Promise promise) {
        oauthManager.signOut(promise);
    }

    @Override public void invalidate() {
        oauthManager.onReactContextDestroyed();
        super.invalidate();
    }
}
