#include "SpeechEngine.h"
#include <android/log.h>
#include <chrono>
#include <algorithm>

#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "SpeechEngine", __VA_ARGS__)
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
SpeechEngine::SpeechEngine(std::string e,std::string s,ResultCallback cb):engineId_(std::move(e)),sessionId_(std::move(s)),callback_(cb){}
SpeechEngine::~SpeechEngine(){ stop(); if(recognizer_) vosk_recognizer_free(recognizer_); if(model_) vosk_model_free(model_); }
bool SpeechEngine::start(const std::string& path) {
    std::lock_guard<std::mutex> l(inputMutex_);
    if(path.empty() || started_) return false;
    model_=vosk_model_new(path.c_str()); if(!model_) return false;
    recognizer_=vosk_recognizer_new(model_,16000.0f);
    if(!recognizer_){vosk_model_free(model_);model_=nullptr;return false;}
    vosk_recognizer_set_max_alternatives(recognizer_,0); vosk_recognizer_set_words(recognizer_,1);
    audioBuffer_.clear(); recognition_.drainPending=false; recognition_.running=true; started_=true;
    try { recognition_.worker=std::thread(&SpeechEngine::recognitionLoop,this); }
    catch(...) { started_=false;recognition_.running=false;vosk_recognizer_free(recognizer_);recognizer_=nullptr;vosk_model_free(model_);model_=nullptr;return false; }
    return true;
}
void SpeechEngine::pushAudio(const int16_t* d,size_t n){ std::lock_guard<std::mutex> l(inputMutex_); if(started_ && recognition_.running) audioBuffer_.push(d,n); }
void SpeechEngine::emit(const char* type,const std::string& text){if(!text.empty()&&callback_) callback_(engineId_.c_str(),sessionId_.c_str(),type,text.c_str(),false,0);}
void SpeechEngine::stop(){
    std::lock_guard<std::mutex> l(inputMutex_);
    if(!started_.exchange(false) && !recognition_.worker.joinable()) return;
    if(recognition_.worker.joinable()) {
        auto queued=audioBuffer_.size();
        recognition_.drainDeadlineMs=monotonicMillis()+std::min<long long>(30000,2000+static_cast<long long>(queued)*3000/16000);
        recognition_.drainPending=true; recognition_.running=false; recognition_.worker.join();
    }
    audioBuffer_.clear();
    if(recognizer_){ emit("final",extractText(vosk_recognizer_final_result(recognizer_),"text")); vosk_recognizer_reset(recognizer_); }
}
void SpeechEngine::recognitionLoop(){
    int16_t tmp[4000]; std::string lastPartial;
    while(recognition_.running || recognition_.drainPending){
        size_t n=audioBuffer_.pop(tmp,4000);
        if(n && recognizer_){
            if(vosk_recognizer_accept_waveform_s(recognizer_,tmp,n)){emit("final",extractText(vosk_recognizer_result(recognizer_),"text"));lastPartial.clear();}
            else {auto p=extractText(vosk_recognizer_partial_result(recognizer_),"partial");if(!p.empty()&&p!=lastPartial){lastPartial=p;emit("partial",p);}}
        }
        if(!recognition_.running){if(audioBuffer_.size()==0){recognition_.drainPending=false;break;}if(monotonicMillis()>=recognition_.drainDeadlineMs){LOGE("Recognition queue drain timed out");recognition_.drainPending=false;break;}}
        if(!n) std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
}
std::string SpeechEngineRegistry::key(const std::string& e,const std::string& s){return std::to_string(e.size())+":"+e+s;}
bool SpeechEngineRegistry::init(ResultCallback cb){std::lock_guard<std::mutex> l(mutex_);vosk_set_log_level(0);callback_=cb;initialized_=true;return true;}
bool SpeechEngineRegistry::start(const std::string& e,const std::string& s,const std::string& p){
    std::shared_ptr<SpeechEngine> session;
    {std::lock_guard<std::mutex> l(mutex_);if(!initialized_)return false;auto k=key(e,s);if(sessions_.count(k))return false;session=std::make_shared<SpeechEngine>(e,s,callback_);sessions_[k]=session;}
    if(session->start(p)) return true;
    {std::lock_guard<std::mutex> l(mutex_);auto it=sessions_.find(key(e,s));if(it!=sessions_.end()&&it->second==session)sessions_.erase(it);} return false;
}
void SpeechEngineRegistry::push(const std::string&e,const std::string&s,const int16_t*d,size_t n){std::shared_ptr<SpeechEngine>x;{std::lock_guard<std::mutex>l(mutex_);auto i=sessions_.find(key(e,s));if(i!=sessions_.end())x=i->second;}if(x)x->pushAudio(d,n);}
void SpeechEngineRegistry::stop(const std::string&e,const std::string&s){std::shared_ptr<SpeechEngine>x;{std::lock_guard<std::mutex>l(mutex_);auto i=sessions_.find(key(e,s));if(i!=sessions_.end())x=i->second;}if(x)x->stop();}
void SpeechEngineRegistry::destroy(const std::string&e,const std::string&s){std::shared_ptr<SpeechEngine>x;{std::lock_guard<std::mutex>l(mutex_);auto i=sessions_.find(key(e,s));if(i!=sessions_.end()){x=i->second;sessions_.erase(i);}}if(x)x->stop();}
void SpeechEngineRegistry::shutdown(){std::map<std::string,std::shared_ptr<SpeechEngine>> old;{std::lock_guard<std::mutex>l(mutex_);initialized_=false;old.swap(sessions_);}for(auto&x:old)x.second->stop();old.clear();}
bool SpeechEngineRegistry::isInitialized()const{std::lock_guard<std::mutex>l(mutex_);return initialized_;}
