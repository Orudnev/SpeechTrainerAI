#pragma once
#include <thread>
#include <atomic>

struct RecognitionThread {
    std::thread worker;
    std::atomic<bool> running{false};
    std::atomic<bool> drainPending{false};
    std::atomic<long long> drainDeadlineMs{0};
};
