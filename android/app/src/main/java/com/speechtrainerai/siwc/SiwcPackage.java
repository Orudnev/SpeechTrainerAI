package com.speechtrainerai.siwc;

import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.uimanager.ViewManager;
import com.speechtrainerai.BuildConfig;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public final class SiwcPackage implements ReactPackage {
    @Override public List<NativeModule> createNativeModules(ReactApplicationContext context) {
        List<NativeModule> modules = new ArrayList<>();
        modules.add(new SiwcModule(context));
        if (BuildConfig.DEBUG) {
            try {
                Class<?> debugModule = Class.forName("com.speechtrainerai.siwc.SiwcDebugModule");
                modules.add((NativeModule) debugModule.getConstructor(ReactApplicationContext.class).newInstance(context));
            } catch (Exception e) {
                throw new IllegalStateException("Could not initialize the debug-only SIWC test module.", e);
            }
        }
        return modules;
    }

    @Override public List<ViewManager> createViewManagers(ReactApplicationContext context) {
        return Collections.emptyList();
    }
}
