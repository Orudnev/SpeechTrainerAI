package com.speechtrainerai.rn_java_connector;

import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.uimanager.ViewManager;
import com.speechtrainerai.BuildConfig;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public class RnJavaConnectorPackage implements ReactPackage {

    @Override
    public List<NativeModule> createNativeModules(
            ReactApplicationContext reactContext) {

        List<NativeModule> modules = new ArrayList<>();
        modules.add(new RnJavaConnectorModule(reactContext));
        if (BuildConfig.DEBUG) {
            try {
                Class<?> debugModule = Class.forName("com.speechtrainerai.asr.VoskGrammarDebugSession");
                modules.add((NativeModule) debugModule.getConstructor(ReactApplicationContext.class).newInstance(reactContext));
            } catch (Exception e) {
                throw new IllegalStateException("Could not initialize the debug-only Vosk WAV test module.", e);
            }
        }
        return modules;
    }

    @Override
    public List<ViewManager> createViewManagers(
            ReactApplicationContext reactContext) {
        return Collections.emptyList();
    }
}

