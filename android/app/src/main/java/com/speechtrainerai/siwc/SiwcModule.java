package com.speechtrainerai.siwc;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;

public final class SiwcModule extends ReactContextBaseJavaModule {
    private static volatile SiwcOAuthManager debugManagerInstance;
    private final SiwcOAuthManager oauthManager;

    SiwcModule(ReactApplicationContext context) {
        super(context);
        oauthManager = new SiwcOAuthManager(context);
        debugManagerInstance = oauthManager;
    }

    static SiwcOAuthManager debugManager() { return debugManagerInstance; }

    @Override public String getName() { return "SiwcModule"; }

    @ReactMethod
    public void signIn(Promise promise) {
        oauthManager.signIn(getCurrentActivity(), promise);
    }

    @ReactMethod
    public void getConnectionStatus(Promise promise) {
        oauthManager.getConnectionStatus(promise);
    }

    @ReactMethod
    public void getAvailableModels(Promise promise) {
        oauthManager.getAvailableModels(promise);
    }

    @ReactMethod
    public void signOut(Promise promise) {
        oauthManager.signOut(promise);
    }

    @ReactMethod
    public void sendPrompt(String prompt, String model, Promise promise) {
        oauthManager.sendPrompt(prompt, model, promise);
    }

    @ReactMethod
    public void sendPromptStream(String prompt,String model,String requestId,Promise promise) {
        oauthManager.sendPromptStream(prompt,model,requestId,promise);
    }

    @ReactMethod public void addListener(String eventName) {
        if("siwcStreamEvent".equals(eventName))oauthManager.addStreamListener();
    }

    @ReactMethod public void removeListeners(double count) { oauthManager.removeStreamListeners(count); }

    @Override public void invalidate() {
        oauthManager.onReactContextDestroyed();
        if(debugManagerInstance==oauthManager)debugManagerInstance=null;
        super.invalidate();
    }
}
