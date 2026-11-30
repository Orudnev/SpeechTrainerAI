package com.speechtrainerai.siwc;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;

/** Debug-build-only SIWC test controls. Not compiled into release variants. */
public final class SiwcDebugModule extends ReactContextBaseJavaModule {
    public SiwcDebugModule(ReactApplicationContext context) { super(context); }

    @Override public String getName() { return "SiwcDebugModule"; }

    @ReactMethod public void setExpiryOverrideForTesting(double secondsFromNow,
                                                          boolean bypassEarliestRefreshAt,
                                                          Promise promise) {
        SiwcOAuthManager manager=SiwcModule.debugManager();
        if(manager==null) { promise.reject("SIWC_DEBUG_UNAVAILABLE","The SIWC manager is unavailable."); return; }
        try { promise.resolve(manager.debugSetExpiryOverrideForTesting((long)secondsFromNow,bypassEarliestRefreshAt)); }
        catch(Exception e) { promise.reject("SIWC_DEBUG_ERROR",e.getMessage()); }
    }

    @ReactMethod public void resetExpiryOverrideForTesting(Promise promise) {
        SiwcOAuthManager manager=SiwcModule.debugManager();
        if(manager==null) { promise.reject("SIWC_DEBUG_UNAVAILABLE","The SIWC manager is unavailable."); return; }
        try { manager.debugResetExpiryOverrideForTesting(); promise.resolve(null); }
        catch(Exception e) { promise.reject("SIWC_DEBUG_ERROR",e.getMessage()); }
    }

    @ReactMethod public void getDiagnostics(Promise promise) {
        SiwcOAuthManager manager=SiwcModule.debugManager();
        if(manager==null) { promise.reject("SIWC_DEBUG_UNAVAILABLE","The SIWC manager is unavailable."); return; }
        try { promise.resolve(manager.debugDiagnosticsSnapshot()); }
        catch(Exception e) { promise.reject("SIWC_DEBUG_ERROR",e.getMessage()); }
    }
}
