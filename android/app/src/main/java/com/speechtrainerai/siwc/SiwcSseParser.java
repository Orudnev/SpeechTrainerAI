package com.speechtrainerai.siwc;

import java.util.ArrayList;
import java.util.List;

/** Incremental parser for the SSE line format. Network chunk boundaries are irrelevant. */
final class SiwcSseParser {
    interface Listener { void onEvent(String event, String data) throws Exception; }

    private final Listener listener;
    private final StringBuilder line = new StringBuilder();
    private final List<String> dataLines = new ArrayList<>();
    private String eventName = "";
    private boolean hasData;
    private boolean skipLf;
    private boolean finished;

    SiwcSseParser(Listener listener) { this.listener = listener; }

    void feed(CharSequence chunk) throws Exception {
        if (finished) throw new IllegalStateException("SSE parser is already finished.");
        for (int i = 0; i < chunk.length(); i++) {
            char c = chunk.charAt(i);
            if (skipLf) {
                skipLf = false;
                if (c == '\n') continue;
            }
            if (c == '\r') {
                processLine();
                skipLf = true;
            } else if (c == '\n') {
                processLine();
            } else {
                line.append(c);
            }
        }
    }

    void finish() throws Exception {
        if (finished) return;
        finished = true;
        if (line.length() > 0) processLine();
        dispatch();
    }

    private void processLine() throws Exception {
        if (line.length() == 0) {
            dispatch();
            return;
        }
        String value = line.toString();
        line.setLength(0);
        if (value.charAt(0) == ':') return; // SSE comment / keep-alive.
        int colon = value.indexOf(':');
        String field = colon < 0 ? value : value.substring(0, colon);
        String fieldValue = colon < 0 ? "" : value.substring(colon + 1);
        if (fieldValue.startsWith(" ")) fieldValue = fieldValue.substring(1);
        if ("event".equals(field)) eventName = fieldValue;
        else if ("data".equals(field)) { dataLines.add(fieldValue); hasData = true; }
    }

    private void dispatch() throws Exception {
        if (!hasData && eventName.isEmpty()) return;
        StringBuilder data = new StringBuilder();
        for (int i = 0; i < dataLines.size(); i++) {
            if (i > 0) data.append('\n');
            data.append(dataLines.get(i));
        }
        listener.onEvent(eventName, data.toString());
        eventName = "";
        dataLines.clear();
        hasData = false;
    }
}
