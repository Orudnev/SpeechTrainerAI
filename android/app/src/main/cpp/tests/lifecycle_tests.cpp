#include "SpeechEngine.h"
#include <cassert>
#include <chrono>
#include <condition_variable>
#include <iostream>
#include <mutex>
#include <thread>
#include <unordered_map>
#include <vector>

struct VoskModel { int id; int children = 0; };
struct VoskRecognizer { int id; VoskModel* model; int accepted = 0; };

class FakeVosk final : public VoskApi {
public:
    VoskModel* modelNew(const char* path) override {
        std::unique_lock<std::mutex> l(mutex);
        if (blockModelCreate) { enteredModelCreate=true; cv.notify_all(); cv.wait(l,[&]{return releaseModelCreate;}); }
        if (failModel || !path || !*path) return nullptr;
        auto* m=new VoskModel{++nextModel}; ++modelsCreated; ++modelsLive; return m;
    }
    void modelFree(VoskModel* m) override { std::unique_lock<std::mutex> l(mutex); assert(m->children==0); if(blockModelFree){enteredModelFree=true;cv.notify_all();cv.wait(l,[&]{return releaseModelFree;});} --modelsLive; ++modelsFreed; delete m; cv.notify_all(); }
    VoskRecognizer* recognizerNew(VoskModel* m,float rate) override { std::lock_guard<std::mutex> l(mutex); assert(rate==16000.0f); if(failRecognizer)return nullptr; auto* r=new VoskRecognizer{++nextRecognizer,m};++m->children;++recognizersCreated;++recognizersLive;return r; }
    VoskRecognizer* recognizerNewGrammar(VoskModel* m,float rate,const char* grammar) override { std::lock_guard<std::mutex> l(mutex); assert(rate==16000.0f); assert(grammar && *grammar); ++grammarCreates; if(failRecognizer)return nullptr; auto* r=new VoskRecognizer{++nextRecognizer,m};++m->children;++recognizersCreated;++recognizersLive;return r; }
    void recognizerFree(VoskRecognizer* r) override { std::lock_guard<std::mutex> l(mutex); assert(activeByRecognizer[r->id]==0);--r->model->children;--recognizersLive;++recognizersFreed;delete r; }
    void setMaxAlternatives(VoskRecognizer*,int) override {}
    void setWords(VoskRecognizer*,int) override {}
    int acceptWaveform(VoskRecognizer* r,const short* d,int n) override {
        { std::unique_lock<std::mutex> l(mutex); ++activeCalls; ++activeByRecognizer[r->id]; ++r->accepted; acceptedSamples[r->id].insert(acceptedSamples[r->id].end(),d,d+n); if(blockAccept){enteredAccept=true;cv.notify_all();cv.wait(l,[&]{return releaseAccept;});} }
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
        { std::lock_guard<std::mutex> l(mutex); --activeCalls; --activeByRecognizer[r->id]; cv.notify_all(); }
        return 0;
    }
    const char* result(VoskRecognizer*) override { return "{\"text\":\"done\"}"; }
    const char* partialResult(VoskRecognizer*) override { return "{\"partial\":\"word\"}"; }
    const char* finalResult(VoskRecognizer*) override { return "{\"text\":\"final\"}"; }
    void reset(VoskRecognizer*) override { ++resets; }
    void setLogLevel(int) override {}

    std::mutex mutex; std::condition_variable cv;
    bool failModel=false,failRecognizer=false,blockModelCreate=false,enteredModelCreate=false,releaseModelCreate=false;
    bool blockModelFree=false,enteredModelFree=false,releaseModelFree=false;
    bool blockAccept=false,enteredAccept=false,releaseAccept=false;
    int nextModel=0,nextRecognizer=0,modelsCreated=0,modelsFreed=0,modelsLive=0;
    int grammarCreates=0;
    int recognizersCreated=0,recognizersFreed=0,recognizersLive=0,activeCalls=0,resets=0;
    std::unordered_map<int,std::vector<short>> acceptedSamples;
    std::unordered_map<int,int> activeByRecognizer;
};

struct Event { std::string engine,session,type,text; };
static std::mutex eventsMutex;
static std::vector<Event> events;
static void callback(const char* e,const char* s,const char* t,const char* x,bool,int){std::lock_guard<std::mutex> l(eventsMutex);events.push_back({e,s,t,x});}
static void check(bool condition,const char* message){if(!condition){std::cerr<<"FAILED: "<<message<<std::endl;std::abort();}}
static void settle(){std::this_thread::sleep_for(std::chrono::milliseconds(40));}

static void repeatedCommandWithoutFinal(){
    FakeVosk api;
    SpeechEngineRegistry registry(api);
    registry.init(callback);
    check(registry.start("vosk-ru","cmd","model"),"start command recognizer");
    short samples[8000] = {};
    registry.push("vosk-ru","cmd",samples,8000);
    {
        std::unique_lock<std::mutex> lock(api.mutex);
        check(api.cv.wait_for(lock, std::chrono::seconds(2), [&] {
            return api.acceptedSamples[1].size() == 8000 && api.activeCalls == 0;
        }), "first command processed before the boundary");
    }
    registry.beginUtterance("vosk-ru","cmd");
    registry.push("vosk-ru","cmd",samples,8000);
    registry.shutdown();
    std::lock_guard<std::mutex> lock(eventsMutex);
    check(events.size()==3 && events[0].type=="partial" && events[1].type=="partial"
        && events[0].text==events[1].text && events[2].type=="final",
        "same partial once per command, even without an intervening final");
    check(api.resets==2,"reset on command boundary and stop");
    events.clear();
}

static void independentSessionsAndStaleCalls(){
    FakeVosk api; SpeechEngineRegistry r(api);check(r.init(callback),"init");
    check(r.start("train","A","model-a"),"start A");check(r.start("command","B","model-b"),"start B");check(r.sessionCount()==2,"two registry entries");
    short a[16000];short b[16000];for(auto&v:a)v=11;for(auto&v:b)v=22;
    r.push("train","A",a,16000);r.push("command","B",b,16000);settle();
    {std::lock_guard<std::mutex> l(eventsMutex);for(const auto& e:events)check((e.engine=="train"&&e.session=="A")||(e.engine=="command"&&e.session=="B"),"callback retains immutable session identity");events.clear();}
    check(api.acceptedSamples.size()==2,"both independent recognizers accepted PCM");
    for(const auto& it:api.acceptedSamples){check(!it.second.empty(),"recognizer got PCM");const short expected=it.first==1?11:22;for(short v:it.second)check(v==expected,"PCM did not cross sessions");}
    r.stop("train","A");check(api.resets==1,"only stopped session reset");check(r.sessionCount()==2,"stop retains session until destroy");
    r.push("command","B",b,16000);settle();check(api.resets==1,"session B remains live after stopping A");
    r.destroy("train","A");check(r.sessionCount()==1,"destroy removed only A");check(api.recognizersLive==1&&api.modelsLive==1,"A resources released, B resources retained");
    int acceptedBefore=0;for(const auto& it:api.acceptedSamples)acceptedBefore+=static_cast<int>(it.second.size());
    r.push("train","A",a,16000);r.stop("train","A");settle();int acceptedAfter=0;for(const auto& it:api.acceptedSamples)acceptedAfter+=static_cast<int>(it.second.size());check(acceptedBefore==acceptedAfter,"stale calls ignored");
    r.destroy("command","B");r.shutdown();check(api.modelsLive==0&&api.recognizersLive==0,"all resources released");
    check(api.modelsCreated==api.modelsFreed&&api.recognizersCreated==api.recognizersFreed,"balanced resources");
}

static void grammarRecognizerIsSeparateFromTraining(){
    FakeVosk api; SpeechEngineRegistry r(api); check(r.init(callback),"grammar init");
    check(r.start("train","training","model"),"training recognizer starts through default API");
    check(api.grammarCreates==0,"training recognizer did not use grammar API");
    const std::string grammar="[\"listen repeat last word\",\"listen next word\",\"listen previous word\",\"listen pause\"]";
    check(r.startGrammar("command-debug","command","model",grammar),"separate grammar recognizer starts");
    check(api.grammarCreates==1,"command recognizer used grammar API");
    check(r.sessionCount()==2,"training and command recognizers are independent sessions");
    r.destroy("command-debug","command");
    check(api.recognizersLive==1&&api.modelsLive==1,"command resources released without stopping training");
    r.destroy("train","training"); r.shutdown();
    check(api.recognizersLive==0&&api.modelsLive==0,"all grammar test resources released");

    FakeVosk failingApi; failingApi.failRecognizer=true;
    SpeechEngineRegistry failingRegistry(failingApi); check(failingRegistry.init(callback),"grammar failure init");
    check(!failingRegistry.startGrammar("command-debug","failed","model",grammar),"failed grammar recognizer is rejected");
    check(failingRegistry.sessionCount()==0&&failingApi.modelsLive==0,"model released when grammar recognizer creation fails");
    failingRegistry.shutdown();
}

static void startDestroyAndShutdownRaces(){
    FakeVosk api;SpeechEngineRegistry r(api);r.init(callback);
    {std::lock_guard<std::mutex> l(api.mutex);api.blockModelCreate=true;}
    bool startResult=false;std::thread starter([&]{startResult=r.start("e","s","m");});
    {std::unique_lock<std::mutex> l(api.mutex);api.cv.wait(l,[&]{return api.enteredModelCreate;});}
    std::atomic<bool> destroyDone{false};std::thread destroyer([&]{r.destroy("e","s");destroyDone=true;});
    std::this_thread::sleep_for(std::chrono::milliseconds(20));check(!destroyDone,"destroy waits for in-progress start");
    {std::lock_guard<std::mutex> l(api.mutex);api.releaseModelCreate=true;api.cv.notify_all();}
    starter.join();destroyer.join();check(startResult,"concurrent start completed");check(r.sessionCount()==0,"destroy removed concurrent session");
    check(api.modelsLive==0&&api.recognizersLive==0,"concurrent start/destroy leaves no worker resources");

    check(r.start("e","shutdown","m"),"start before shutdown");
    std::atomic<bool> shutdownDone{false};std::thread shutdowner([&]{r.shutdown();shutdownDone=true;});
    shutdowner.join();check(shutdownDone&&api.modelsLive==0&&api.recognizersLive==0,"shutdown joins and frees registered sessions");
    check(!r.isInitialized()&&r.sessionCount()==0,"shutdown leaves empty uninitialized registry");
    check(r.init(callback),"reinit after completed shutdown");check(r.start("e","again","m"),"start after reinit");r.destroy("e","again");r.shutdown();
}

static void failedInitializationAndRepeatedCycles(){
    FakeVosk api;SpeechEngineRegistry r(api);r.init(callback);
    api.failModel=true;check(!r.start("e","bad-model","m"),"model failure propagated");check(r.sessionCount()==0&&api.modelsLive==0,"model failure leaves no registry entry/resource");api.failModel=false;
    api.failRecognizer=true;check(!r.start("e","bad-recognizer","m"),"recognizer failure propagated");check(r.sessionCount()==0&&api.modelsLive==0&&api.recognizersLive==0,"recognizer failure frees model and entry");api.failRecognizer=false;
    for(int i=0;i<100;++i){std::string id=std::to_string(i);check(r.start("e",id,"m"),"cycle start");r.stop("e",id);r.destroy("e",id);check(r.sessionCount()==0,"cycle leaves registry empty");}
    r.shutdown();check(api.modelsLive==0&&api.recognizersLive==0,"cycles release resources");check(api.modelsCreated==api.modelsFreed&&api.recognizersCreated==api.recognizersFreed,"cycles have balanced allocations");
}

static void concurrentPushStopAndShutdownDrain(){
    FakeVosk api;SpeechEngineRegistry r(api);r.init(callback);check(r.start("e","push-stop","m"),"start concurrent push-stop session");
    short samples[4000]={};std::atomic<bool> keepPushing{true};std::thread pusher([&]{while(keepPushing)r.push("e","push-stop",samples,4000);});
    std::this_thread::sleep_for(std::chrono::milliseconds(10));std::thread stopper([&]{r.stop("e","push-stop");});stopper.join();keepPushing=false;pusher.join();
    r.destroy("e","push-stop");check(api.activeCalls==0&&api.modelsLive==0&&api.recognizersLive==0,"push racing stop/destroy leaves no active Vosk operation");

    {std::lock_guard<std::mutex> l(api.mutex);api.blockAccept=true;api.releaseAccept=false;api.enteredAccept=false;}
    check(r.start("e","shutdown-drain","m"),"start shutdown drain session");r.push("e","shutdown-drain",samples,4000);
    {std::unique_lock<std::mutex> l(api.mutex);api.cv.wait(l,[&]{return api.enteredAccept;});}
    std::atomic<bool> shutdownDone{false};std::thread shutdowner([&]{r.shutdown();shutdownDone=true;});
    std::this_thread::sleep_for(std::chrono::milliseconds(20));check(!shutdownDone,"shutdown waits for a worker inside recognizer operation");
    std::atomic<bool> initDone{false};std::thread initializer([&]{check(r.init(callback),"init during shutdown");initDone=true;});
    std::this_thread::sleep_for(std::chrono::milliseconds(20));check(!initDone,"reinitialization cannot overlap unfinished shutdown");
    {std::lock_guard<std::mutex> l(api.mutex);api.releaseAccept=true;api.cv.notify_all();}
    shutdowner.join();initializer.join();check(shutdownDone&&initDone&&api.activeCalls==0&&api.modelsLive==0&&api.recognizersLive==0,"shutdown completes before reinit and frees prior resources");r.shutdown();
}

static void stoppedEngineCannotRestart(){
    FakeVosk api;SpeechEngineRegistry r(api);check(r.init(callback),"restart test registry init");
    check(r.start("restart","session","model"),"restart test start");r.stop("restart","session");
    const int modelsAfterStop=api.modelsCreated,recognizersAfterStop=api.recognizersCreated;
    check(!r.start("restart","session","model"),"stopped registered identity cannot start again");
    check(api.modelsCreated==modelsAfterStop&&api.recognizersCreated==recognizersAfterStop,"duplicate registry start allocates nothing");
    r.destroy("restart","session");r.shutdown();
    check(api.modelsCreated==api.modelsFreed&&api.recognizersCreated==api.recognizersFreed,"registry restart test balances allocations");

    FakeVosk directApi;SpeechEngine oneShot("direct","one-shot",callback,directApi);
    check(oneShot.start("model"),"direct SpeechEngine start");oneShot.stop();
    const int directModels=directApi.modelsCreated,directRecognizers=directApi.recognizersCreated;
    check(!oneShot.start("model"),"stopped SpeechEngine object is one-shot");
    check(directApi.modelsCreated==directModels&&directApi.recognizersCreated==directRecognizers,"restart attempt does not overwrite resources");
    oneShot.destroy();oneShot.stop();oneShot.destroy();
    check(directApi.modelsCreated==directApi.modelsFreed&&directApi.recognizersCreated==directApi.recognizersFreed,"idempotent destroy frees each resource once");
}

static void identityStaysReservedUntilDestroyCleanup(){
    FakeVosk api;SpeechEngineRegistry r(api);r.init(callback);check(r.start("same","identity","model"),"reserved identity initial start");
    {std::lock_guard<std::mutex> l(api.mutex);api.blockModelFree=true;api.releaseModelFree=false;api.enteredModelFree=false;}
    std::thread destroyer([&]{r.destroy("same","identity");});
    {std::unique_lock<std::mutex> l(api.mutex);check(api.cv.wait_for(l,std::chrono::seconds(5),[&]{return api.enteredModelFree;}),"destroy reached blocked model cleanup");}
    check(!r.start("same","identity","model"),"same identity rejected while destruction frees model");
    check(api.modelsCreated==1&&api.modelsFreed==0,"identity reservation lasts through model cleanup");
    {std::lock_guard<std::mutex> l(api.mutex);api.releaseModelFree=true;api.cv.notify_all();}
    destroyer.join();
    check(api.modelsLive==0&&api.recognizersLive==0,"destroy finished releasing old session resources");
    check(r.start("same","identity","model"),"identity can be reused after destroy cleanup");
    r.destroy("same","identity");r.shutdown();
    check(api.modelsCreated==api.modelsFreed&&api.recognizersCreated==api.recognizersFreed,"destroy identity race balances allocations");
}

int main(){repeatedCommandWithoutFinal();independentSessionsAndStaleCalls();grammarRecognizerIsSeparateFromTraining();startDestroyAndShutdownRaces();failedInitializationAndRepeatedCycles();concurrentPushStopAndShutdownDrain();stoppedEngineCannotRestart();identityStaysReservedUntilDestroyCleanup();std::cout<<"All native Vosk lifecycle tests passed"<<std::endl;}
