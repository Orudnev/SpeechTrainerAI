package com.speechtrainerai.siwc;

import org.json.JSONObject;
import java.io.IOException;
import java.io.Reader;

/** Reads a single Responses API SSE stream and emits only text delta events. */
final class SiwcResponseStream {
    interface EventSink { void onDelta(String requestId, String delta); }

    static final class StreamFailure extends Exception {
        final String code;
        StreamFailure(String code, String message) { super(message); this.code = code; }
    }

    static String read(Reader reader, String requestId, EventSink sink) throws StreamFailure {
        StringBuilder text = new StringBuilder();
        boolean[] completed = {false};
        SiwcSseParser parser = new SiwcSseParser((eventName, data) -> {
            if (completed[0]) return;
            String type = eventName;
            JSONObject payload = null;
            boolean needsPayload = type.isEmpty() || isKnownEvent(type);
            if (needsPayload) {
                try { payload = new JSONObject(data); }
                catch (Exception e) { throw new StreamFailure(SiwcModels.INVALID_RESPONSE, "The model returned invalid SSE event data."); }
                if (type.isEmpty()) type = payload.optString("type", "");
            }
            switch (type) {
                case "response.output_text.delta": {
                    Object value = payload == null ? null : payload.opt("delta");
                    if (!(value instanceof String))
                        throw new StreamFailure(SiwcModels.INVALID_RESPONSE, "The model returned an invalid text delta.");
                    String delta = (String)value;
                    text.append(delta);
                    sink.onDelta(requestId, delta);
                    break;
                }
                case "response.completed":
                    completed[0] = true;
                    break;
                case "response.failed":
                case "error":
                    throw new StreamFailure(SiwcModels.API_ERROR, safeStreamError(payload));
                case "response.output_text.done":
                    // The assembled response is returned only after response.completed.
                    break;
                default:
                    // Other Responses events are intentionally ignored.
                    break;
            }
        });

        char[] buffer = new char[1024];
        try {
            int count;
            while (!completed[0] && (count = reader.read(buffer)) != -1) {
                parser.feed(new String(buffer, 0, count));
            }
            if (!completed[0]) parser.finish();
        } catch (StreamFailure failure) {
            throw failure;
        } catch (IOException networkError) {
            throw new StreamFailure(SiwcModels.NETWORK_ERROR, "A network error interrupted the response stream.");
        } catch (Exception failure) {
            throw new StreamFailure(SiwcModels.INVALID_RESPONSE, "The response stream could not be parsed.");
        }
        if (!completed[0])
            throw new StreamFailure(SiwcModels.INCOMPLETE_RESPONSE, "The response stream ended before completion.");
        return text.toString();
    }

    private static boolean isKnownEvent(String type) {
        return "response.output_text.delta".equals(type) || "response.output_text.done".equals(type)
                || "response.completed".equals(type) || "response.failed".equals(type) || "error".equals(type);
    }

    private static String safeStreamError(JSONObject event) {
        if (event == null) return "The model response failed.";
        JSONObject response = event.optJSONObject("response");
        if (response != null) {
            JSONObject error = response.optJSONObject("error");
            String message = safeMessage(error);
            if (message != null) return message;
        }
        String message = safeMessage(event.optJSONObject("error"));
        if (message != null) return message;
        message = event.optString("message", "").trim();
        if (message.isEmpty()) return "The model response failed.";
        return message.length() > 500 ? message.substring(0, 500) : message;
    }

    private static String safeMessage(JSONObject error) {
        if (error == null) return null;
        String message = error.optString("message", "").trim();
        if (message.isEmpty()) return null;
        return message.length() > 500 ? message.substring(0, 500) : message;
    }

    private SiwcResponseStream() {}
}
