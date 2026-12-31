#pragma once
#include <vector>
#include <mutex>
#include <algorithm>

class AudioBuffer {
public:
    explicit AudioBuffer(size_t maxFrames = 16000 * 10)
            : maxFrames_(maxFrames) {}

    void push(const int16_t* data, size_t frames) {
        if (data == nullptr || frames == 0) return;
        std::lock_guard<std::mutex> lock(mutex_);

        if (frames >= maxFrames_) {
            buffer_.assign(data + frames - maxFrames_, data + frames);
            return;
        }

        if (buffer_.size() + frames > maxFrames_) {
            size_t overflow = (buffer_.size() + frames) - maxFrames_;
            buffer_.erase(buffer_.begin(), buffer_.begin() + overflow);
        }

        buffer_.insert(buffer_.end(), data, data + frames);
    }

    // Discard the tail of a consumed command. Take the boundary and the
    // next samples under the same lock so new speech cannot precede reset.
    void beginUtterance() {
        std::lock_guard<std::mutex> lock(mutex_);
        buffer_.clear();
        resetPending_ = true;
    }

    size_t pop(int16_t* out, size_t maxFrames, bool& reset) {
        std::lock_guard<std::mutex> lock(mutex_);
        reset = resetPending_;
        resetPending_ = false;

        size_t n = std::min(maxFrames, buffer_.size());

        std::copy(buffer_.begin(), buffer_.begin() + n, out);

        buffer_.erase(buffer_.begin(), buffer_.begin() + n);

        return n;
    }

    // ============================================================
    // ✅ NEW: Clear buffer safely
    // ============================================================
    void clear() {
        std::lock_guard<std::mutex> lock(mutex_);
        buffer_.clear();
    }

    size_t size() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return buffer_.size();
    }

private:
    bool resetPending_ = false;
    std::vector<int16_t> buffer_;
    size_t maxFrames_;
    mutable std::mutex mutex_;
};
