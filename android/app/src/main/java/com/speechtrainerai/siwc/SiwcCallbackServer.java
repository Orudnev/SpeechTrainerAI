package com.speechtrainerai.siwc;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/** One-shot HTTP callback listener bound only to IPv4 loopback. */
final class SiwcCallbackServer implements AutoCloseable {
    private static final int MAX_HEADER_BYTES = 16 * 1024;
    private final ServerSocket server;
    private volatile Runnable onCallbackConsumed;

    SiwcCallbackServer(int timeoutMs) throws IOException {
        this(timeoutMs, 0);
    }

    SiwcCallbackServer(int timeoutMs, String redirectUri) throws IOException {
        this(timeoutMs, java.net.URI.create(redirectUri).getPort());
        java.net.URI uri = java.net.URI.create(redirectUri);
        if (!"http".equals(uri.getScheme()) || !"127.0.0.1".equals(uri.getHost())
                || !SiwcModels.CALLBACK_PATH.equals(uri.getPath()) || uri.getPort() != server.getLocalPort()) {
            close();
            throw new IOException("Invalid loopback callback URI.");
        }
    }

    private SiwcCallbackServer(int timeoutMs, int port) throws IOException {
        server = new ServerSocket(port, 1, InetAddress.getByName("127.0.0.1"));
        server.setSoTimeout(timeoutMs);
    }

    String getRedirectUri() {
        return "http://127.0.0.1:" + server.getLocalPort() + SiwcModels.CALLBACK_PATH;
    }

    void setOnCallbackConsumed(Runnable callback) { onCallbackConsumed = callback; }

    SiwcModels.Callback awaitCallback(String expectedState, boolean newRegistration)
            throws IOException, CallbackException {
        try (Socket socket = server.accept()) {
            socket.setSoTimeout(10000);
            BufferedInputStream in = new BufferedInputStream(socket.getInputStream());
            String requestLine = readLine(in);
            if (requestLine == null) throw new CallbackException(SiwcModels.CALLBACK_SERVER_ERROR);
            String[] request = requestLine.split(" ");
            if (request.length < 2 || !"GET".equals(request[0])) {
                writeResponse(socket, 405, "Method not allowed");
                throw new CallbackException(SiwcModels.CALLBACK_SERVER_ERROR);
            }

            int headerBytes = requestLine.length();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                headerBytes += line.length();
                if (headerBytes > MAX_HEADER_BYTES) {
                    writeResponse(socket, 431, "Request header too large");
                    throw new CallbackException(SiwcModels.CALLBACK_SERVER_ERROR);
                }
            }

            String target = request[1];
            int q = target.indexOf('?');
            String path = q >= 0 ? target.substring(0, q) : target;
            if (!SiwcModels.CALLBACK_PATH.equals(path)) {
                writeResponse(socket, 404, "Not found");
                throw new CallbackException(SiwcModels.CALLBACK_SERVER_ERROR);
            }
            Map<String, String> params;
            try {
                params = parseQuery(q >= 0 ? target.substring(q + 1) : "");
            } catch (CallbackException malformedQuery) {
                writeResponse(socket, 400, "Invalid authorization response. Return to the app.");
                throw malformedQuery;
            }
            if (!expectedState.equals(params.get("state"))) {
                writeResponse(socket, 400, "Authorization response rejected. Return to the app.");
                throw new CallbackException(SiwcModels.INVALID_STATE);
            }
            if (params.containsKey("error")) {
                writeResponse(socket, 200, "Sign-in was not completed. You can return to the app.");
                close();
                String error = params.get("error");
                throw new CallbackException("access_denied".equals(error)
                        ? SiwcModels.AUTH_CANCELLED : SiwcModels.AUTH_FAILED);
            }
            String code = params.get("code");
            String callbackClientId = params.get("client_id");
            if (code == null || code.isEmpty() || (newRegistration
                    && (callbackClientId == null || callbackClientId.isEmpty()))) {
                writeResponse(socket, 400, "Incomplete authorization response. Return to the app.");
                throw new CallbackException(SiwcModels.CALLBACK_SERVER_ERROR);
            }
            Runnable consume = onCallbackConsumed;
            if (consume != null) {
                try { consume.run(); }
                catch (RuntimeException storageFailure) {
                    writeResponse(socket, 500, "Sign-in could not be safely completed. Return to the app.");
                    close();
                    throw new CallbackException(SiwcModels.STORAGE_ERROR);
                }
            }
            writeResponse(socket, 200, "Sign-in received. Return to the app.");
            close();
            return new SiwcModels.Callback(code, callbackClientId);
        } catch (SocketTimeoutException e) {
            throw new CallbackException(SiwcModels.CALLBACK_TIMEOUT);
        }
    }

    private static String readLine(BufferedInputStream in) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        int previous = -1;
        for (int next; (next = in.read()) != -1;) {
            if (previous == '\r' && next == '\n') {
                byte[] value = bytes.toByteArray();
                return new String(value, 0, Math.max(0, value.length - 1), StandardCharsets.US_ASCII);
            }
            bytes.write(next);
            previous = next;
            if (bytes.size() > MAX_HEADER_BYTES) throw new IOException("HTTP header too large");
        }
        return bytes.size() == 0 ? null : bytes.toString("US-ASCII");
    }

    private static Map<String, String> parseQuery(String query) throws CallbackException {
        Map<String, String> result = new HashMap<>();
        try {
            for (String pair : query.split("&")) {
                int equals = pair.indexOf('=');
                String key = URLDecoder.decode(equals >= 0 ? pair.substring(0, equals) : pair, "UTF-8");
                String value = URLDecoder.decode(equals >= 0 ? pair.substring(equals + 1) : "", "UTF-8");
                if (result.put(key, value) != null)
                    throw new CallbackException(SiwcModels.CALLBACK_SERVER_ERROR);
            }
        } catch (IllegalArgumentException | java.io.UnsupportedEncodingException malformedEncoding) {
            throw new CallbackException(SiwcModels.CALLBACK_SERVER_ERROR);
        }
        return result;
    }

    private static void writeResponse(Socket socket, int status, String message) throws IOException {
        byte[] body = ("<!doctype html><meta charset=\"utf-8\"><title>SpeechTrainerAI</title><p>"
                + message + "</p>").getBytes(StandardCharsets.UTF_8);
        String reason = status == 200 ? "OK" : status == 404 ? "Not Found"
                : status == 405 ? "Method Not Allowed" : status == 431 ? "Request Header Fields Too Large" : "Bad Request";
        BufferedOutputStream out = new BufferedOutputStream(socket.getOutputStream());
        out.write(("HTTP/1.1 " + status + " " + reason + "\r\nContent-Type: text/html; charset=utf-8\r\n"
                + "Content-Length: " + body.length + "\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }

    @Override public void close() {
        try { server.close(); } catch (IOException ignored) { }
    }

    static final class CallbackException extends Exception {
        final String code;
        CallbackException(String code) { super(code); this.code = code; }
    }
}
