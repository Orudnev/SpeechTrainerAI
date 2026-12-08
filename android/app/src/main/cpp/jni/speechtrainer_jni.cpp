#include <jni.h>
#include "../engine/SpeechEngine.h"
#include <android/log.h>
#include <mutex>

static JavaVM* gJvm=nullptr;
static jclass gModuleClass=nullptr;
static jmethodID gOnResult=nullptr;
static std::mutex gCallbackMutex;
static SpeechEngineRegistry gRegistry;
static void emitResult(const char* e,const char* s,const char* t,const char* text,bool error,int code){
    JNIEnv* env=nullptr;bool attached=false;if(!gJvm)return;
    if(gJvm->GetEnv(reinterpret_cast<void**>(&env),JNI_VERSION_1_6)!=JNI_OK){if(gJvm->AttachCurrentThread(&env,nullptr)!=JNI_OK)return;attached=true;}
    jclass cls; jmethodID method;
    {std::lock_guard<std::mutex> l(gCallbackMutex);cls=gModuleClass;method=gOnResult;}
    if(cls&&method){jstring je=env->NewStringUTF(e),js=env->NewStringUTF(s),jt=env->NewStringUTF(t),jx=env->NewStringUTF(text);
        if(je&&js&&jt&&jx)env->CallStaticVoidMethod(cls,method,je,js,jt,jx,(jboolean)error,(jint)code);
        if(env->ExceptionCheck())env->ExceptionClear();
        if(je)env->DeleteLocalRef(je);if(js)env->DeleteLocalRef(js);if(jt)env->DeleteLocalRef(jt);if(jx)env->DeleteLocalRef(jx);
    }
    if(attached)gJvm->DetachCurrentThread();
}
static std::string str(JNIEnv*e,jstring s){if(!s)return {};const char*p=e->GetStringUTFChars(s,nullptr);if(!p)return {};std::string v(p);e->ReleaseStringUTFChars(s,p);return v;}
extern "C" {
JNIEXPORT jboolean JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeInit(JNIEnv* env,jclass clazz){
    std::lock_guard<std::mutex> l(gCallbackMutex);
    if(!gModuleClass)gModuleClass=(jclass)env->NewGlobalRef(clazz);
    if(!gModuleClass)return JNI_FALSE;
    gOnResult=env->GetStaticMethodID(clazz,"onNativeResult","(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;ZI)V");
    if(!gOnResult||env->ExceptionCheck()){env->ExceptionClear();return JNI_FALSE;}
    return gRegistry.init(emitResult)?JNI_TRUE:JNI_FALSE;
}
JNIEXPORT jboolean JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeStartRecognition(JNIEnv*e,jclass,jstring ei,jstring si,jstring path){return gRegistry.start(str(e,ei),str(e,si),str(e,path))?JNI_TRUE:JNI_FALSE;}
JNIEXPORT void JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativePushAudio(JNIEnv*e,jclass,jstring ei,jstring si,jshortArray data,jint frames){if(!data||frames<=0)return;jsize len=e->GetArrayLength(data);if(e->ExceptionCheck()){e->ExceptionClear();return;}jint count=std::min<jint>(frames,len);jshort* p=e->GetShortArrayElements(data,nullptr);if(!p)return;gRegistry.push(str(e,ei),str(e,si),reinterpret_cast<int16_t*>(p),count);e->ReleaseShortArrayElements(data,p,JNI_ABORT);}
JNIEXPORT void JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeStopRecognition(JNIEnv*e,jclass,jstring ei,jstring si){gRegistry.stop(str(e,ei),str(e,si));}
JNIEXPORT void JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeDestroySession(JNIEnv*e,jclass,jstring ei,jstring si){gRegistry.destroy(str(e,ei),str(e,si));}
JNIEXPORT void JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeShutdown(JNIEnv*,jclass){gRegistry.shutdown();}
JNIEXPORT jboolean JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeIsInitialized(JNIEnv*,jclass){return gRegistry.isInitialized()?JNI_TRUE:JNI_FALSE;}
JNIEXPORT void JNICALL JNI_OnUnload(JavaVM*vm,void*){gRegistry.shutdown();JNIEnv*e=nullptr;if(vm->GetEnv((void**)&e,JNI_VERSION_1_6)==JNI_OK){std::lock_guard<std::mutex>l(gCallbackMutex);if(gModuleClass)e->DeleteGlobalRef(gModuleClass);gModuleClass=nullptr;gOnResult=nullptr;}gJvm=nullptr;}
JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM*vm,void*){gJvm=vm;return JNI_VERSION_1_6;}
}
