#include "SpeechEngine.h"
#ifndef SPEECHTRAINER_NATIVE_TEST
#include <android/log.h>
#endif
#include <cstdlib>
#include <chrono>
#include <algorithm>
#include <utility>

#ifndef SPEECHTRAINER_NATIVE_TEST
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "SpeechEngine", __VA_ARGS__)
#else
#define LOGE(...) ((void)0)
#endif
#ifndef SPEECHTRAINER_NATIVE_TEST
class RealVoskApi final : public VoskApi {
public:
    VoskModel* modelNew(const char* p) override { return vosk_model_new(p); }
    void modelFree(VoskModel* p) override { vosk_model_free(p); }
    VoskRecognizer* recognizerNew(VoskModel* m,float r) override { return vosk_recognizer_new(m,r); }
#ifdef SPEECHTRAINER_GRAMMAR_DEBUG
    VoskRecognizer* recognizerNewGrammar(VoskModel* m,float r,const char* g) override { return vosk_recognizer_new_grm(m,r,g); }
#endif
    void recognizerFree(VoskRecognizer* r) override { vosk_recognizer_free(r); }
    void setMaxAlternatives(VoskRecognizer* r,int n) override { vosk_recognizer_set_max_alternatives(r,n); }
    void setWords(VoskRecognizer* r,int n) override { vosk_recognizer_set_words(r,n); }
    int acceptWaveform(VoskRecognizer* r,const short* d,int n) override { return vosk_recognizer_accept_waveform_s(r,d,n); }
    const char* result(VoskRecognizer* r) override { return vosk_recognizer_result(r); }
    const char* partialResult(VoskRecognizer* r) override { return vosk_recognizer_partial_result(r); }
    const char* finalResult(VoskRecognizer* r) override { return vosk_recognizer_final_result(r); }
    void reset(VoskRecognizer* r) override { vosk_recognizer_reset(r); }
    void setLogLevel(int n) override { vosk_set_log_level(n); }
};
VoskApi& realVoskApi(){ static RealVoskApi api; return api; }
#else
VoskApi& realVoskApi(){ std::abort(); }
#endif
static long long monotonicMillis() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}
static std::string extractText(const char* json, const char* field) {
    if (!json) return {};
    std::string s(json), name = std::string("\"") + field + "\"";
    auto p=s.find(name); if(p==std::string::npos) return {};
    auto a=s.find('\"',p+name.size()); if(a==std::string::npos) return {};
    auto b=s.find('\"',a+1); if(b==std::string::npos) return {};
    return s.substr(a+1,b-a-1);
}
SpeechEngine::SpeechEngine(std::string e,std::string s,ResultCallback cb,VoskApi& api):engineId_(std::move(e)),sessionId_(std::move(s)),callback_(cb),api_(api){}
SpeechEngine::~SpeechEngine(){ destroy(); }
bool SpeechEngine::start(const std::string& path) { return startInternal(path, nullptr); }
#if defined(SPEECHTRAINER_GRAMMAR_DEBUG) || defined(SPEECHTRAINER_NATIVE_TEST)
bool SpeechEngine::startGrammar(const std::string& path, const std::string& grammar) { return startInternal(path, &grammar); }
#endif
bool SpeechEngine::startInternal(const std::string& path, const std::string* grammar) {
    std::lock_guard<std::mutex> l(inputMutex_);
    if(path.empty() || lifecycle_ != Lifecycle::CREATED) return false;
    try {
        model_=api_.modelNew(path.c_str()); if(!model_) return false;
#if defined(SPEECHTRAINER_GRAMMAR_DEBUG) || defined(SPEECHTRAINER_NATIVE_TEST)
        recognizer_=(grammar && !grammar->empty()) ? api_.recognizerNewGrammar(model_,16000.0f,grammar->c_str()) : api_.recognizerNew(model_,16000.0f);
#else
        recognizer_=api_.recognizerNew(model_,16000.0f);
#endif
        if(!recognizer_){api_.modelFree(model_);model_=nullptr;lifecycle_=Lifecycle::STOPPED;return false;}
        api_.setMaxAlternatives(recognizer_,0); api_.setWords(recognizer_,1);
        audioBuffer_.clear(); recognition_.drainPending=false; recognition_.running=true;
        try { recognition_.worker=std::thread(&SpeechEngine::recognitionLoop,this); }
        catch(...) { recognition_.running=false;throw; }
        lifecycle_=Lifecycle::RUNNING;
        return true;
    } catch(...) {
        recognition_.running=false;lifecycle_=Lifecycle::STOPPED;
        if(recognizer_){try{api_.recognizerFree(recognizer_);}catch(...){} recognizer_=nullptr;}
        if(model_){try{api_.modelFree(model_);}catch(...){} model_=nullptr;}
        return false;
    }
}
void SpeechEngine::pushAudio(const int16_t* d,size_t n){ try { std::lock_guard<std::mutex> l(inputMutex_); if(lifecycle_ == Lifecycle::RUNNING && recognition_.running) audioBuffer_.push(d,n); } catch(...) {} }
void SpeechEngine::emit(const char* type,const std::string& text){if(!text.empty()&&callback_) callback_(engineId_.c_str(),sessionId_.c_str(),type,text.c_str(),false,0);}
void SpeechEngine::stop(){ std::lock_guard<std::mutex> l(inputMutex_); stopLocked(); }
void SpeechEngine::stopLocked(){
    if(lifecycle_ == Lifecycle::STOPPED || lifecycle_ == Lifecycle::DESTROYED) return;
    lifecycle_ = Lifecycle::STOPPED;
    if(recognition_.worker.joinable()) {
        auto queued=audioBuffer_.size();
        recognition_.drainDeadlineMs=monotonicMillis()+std::min<long long>(30000,2000+static_cast<long long>(queued)*3000/16000);
        recognition_.drainPending=true; recognition_.running=false; recognition_.worker.join();
    }
    audioBuffer_.clear();
    if(recognizer_){
        try { emit("final",extractText(api_.finalResult(recognizer_),"text")); } catch(...) {}
        try { api_.reset(recognizer_); } catch(...) {}
    }
}
void SpeechEngine::destroy(){
    std::lock_guard<std::mutex> l(inputMutex_);
    if(lifecycle_ == Lifecycle::DESTROYED) return;
    stopLocked();
    if(recognizer_){try{api_.recognizerFree(recognizer_);}catch(...){} recognizer_=nullptr;}
    if(model_){try{api_.modelFree(model_);}catch(...){} model_=nullptr;}
    lifecycle_ = Lifecycle::DESTROYED;
}
void SpeechEngine::recognitionLoop(){
    int16_t tmp[4000]; std::string lastPartial;
    try { while(recognition_.running || recognition_.drainPending){
        bool reset = false;
        size_t n=audioBuffer_.pop(tmp,4000,reset);
        if (reset) {
            api_.reset(recognizer_);
            lastPartial.clear();
        }
        if(n && recognizer_){
            if(api_.acceptWaveform(recognizer_,tmp,static_cast<int>(n))){emit("final",extractText(api_.result(recognizer_),"text"));lastPartial.clear();}
            else {auto p=extractText(api_.partialResult(recognizer_),"partial");if(!p.empty()&&p!=lastPartial){lastPartial=p;emit("partial",p);}}
        }
        if(!recognition_.running){if(audioBuffer_.size()==0){recognition_.drainPending=false;break;}if(monotonicMillis()>=recognition_.drainDeadlineMs){LOGE("Recognition queue drain timed out");recognition_.drainPending=false;break;}}
        if(!n) std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }} catch(...) { recognition_.running=false; recognition_.drainPending=false; }
}
std::string SpeechEngineRegistry::key(const std::string& e,const std::string& s){return std::to_string(e.size())+":"+e+s;}
bool SpeechEngineRegistry::init(ResultCallback cb){std::unique_lock<std::mutex> l(mutex_);operationsDone_.wait(l,[this]{return !shuttingDown_;});api_.setLogLevel(0);callback_=cb;initialized_=true;return true;}
bool SpeechEngineRegistry::start(const std::string& e,const std::string& s,const std::string& p){
    return startInternal(e,s,p,nullptr);
}
#if defined(SPEECHTRAINER_GRAMMAR_DEBUG) || defined(SPEECHTRAINER_NATIVE_TEST)
bool SpeechEngineRegistry::startGrammar(const std::string& e,const std::string& s,const std::string& p,const std::string& grammar){
    return startInternal(e,s,p,&grammar);
}
#endif
bool SpeechEngineRegistry::startInternal(const std::string& e,const std::string& s,const std::string& p,const std::string* grammar){
    std::shared_ptr<SpeechEngine> session;
    const auto k=key(e,s);
    {std::lock_guard<std::mutex> l(mutex_);if(!initialized_||shuttingDown_||e.empty()||s.empty()||sessions_.count(k)||destroyingIdentities_.count(k))return false;
        try {session=std::make_shared<SpeechEngine>(e,s,callback_,api_);sessions_[k]=session;} catch(...) {return false;} ++inFlightOperations_;}
    bool ok=false;
    try {
#if defined(SPEECHTRAINER_GRAMMAR_DEBUG) || defined(SPEECHTRAINER_NATIVE_TEST)
        ok=grammar ? session->startGrammar(p,*grammar) : session->start(p);
#else
        ok=session->start(p);
#endif
    } catch(...) { ok=false; }
    {std::lock_guard<std::mutex> l(mutex_);if(!ok){auto it=sessions_.find(k);if(it!=sessions_.end()&&it->second==session)sessions_.erase(it);}--inFlightOperations_;operationsDone_.notify_all();}
    return ok;
}
void SpeechEngineRegistry::push(const std::string&e,const std::string&s,const int16_t*d,size_t n){std::shared_ptr<SpeechEngine>x;{std::lock_guard<std::mutex>l(mutex_);auto i=sessions_.find(key(e,s));if(!initialized_||shuttingDown_||i==sessions_.end())return;x=i->second;++inFlightOperations_;}x->pushAudio(d,n);{std::lock_guard<std::mutex>l(mutex_);--inFlightOperations_;operationsDone_.notify_all();}}
void SpeechEngineRegistry::stop(const std::string&e,const std::string&s){std::shared_ptr<SpeechEngine>x;{std::lock_guard<std::mutex>l(mutex_);auto i=sessions_.find(key(e,s));if(i==sessions_.end()||shuttingDown_)return;x=i->second;++inFlightOperations_;}try{x->stop();}catch(...){} {std::lock_guard<std::mutex>l(mutex_);--inFlightOperations_;operationsDone_.notify_all();}}
void SpeechEngineRegistry::beginUtterance(const std::string& engine, const std::string& session) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = sessions_.find(key(engine, session));
    if (initialized_ && !shuttingDown_ && it != sessions_.end()) it->second->beginUtterance();
}
void SpeechEngineRegistry::destroy(const std::string&e,const std::string&s){
    const auto k=key(e,s);std::shared_ptr<SpeechEngine>x;
    {std::lock_guard<std::mutex>l(mutex_);auto i=sessions_.find(k);if(i==sessions_.end()||shuttingDown_)return;
        try{destroyingIdentities_.insert(k);}catch(...){return;}
        x=i->second;sessions_.erase(i);++inFlightOperations_;}
    try{x->destroy();}catch(...){}
    x.reset();
    {std::lock_guard<std::mutex>l(mutex_);destroyingIdentities_.erase(k);--inFlightOperations_;operationsDone_.notify_all();}
}
void SpeechEngineRegistry::shutdown(){std::map<std::string,std::shared_ptr<SpeechEngine>> old;{std::unique_lock<std::mutex>l(mutex_);if(shuttingDown_){operationsDone_.wait(l,[this]{return !shuttingDown_;});return;}shuttingDown_=true;initialized_=false;operationsDone_.wait(l,[this]{return inFlightOperations_==0;});old.swap(sessions_);}for(auto&x:old){try{x.second->destroy();}catch(...){}}old.clear();{std::lock_guard<std::mutex>l(mutex_);callback_=nullptr;shuttingDown_=false;operationsDone_.notify_all();}}
bool SpeechEngineRegistry::isInitialized()const{std::lock_guard<std::mutex>l(mutex_);return initialized_;}
size_t SpeechEngineRegistry::sessionCount()const{std::lock_guard<std::mutex>l(mutex_);return sessions_.size();}
