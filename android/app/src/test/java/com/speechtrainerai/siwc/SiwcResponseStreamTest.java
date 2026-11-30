package com.speechtrainerai.siwc;

import static org.junit.Assert.*;
import okhttp3.OkHttpClient;
import okhttp3.Response;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.json.JSONObject;
import org.junit.Test;
import java.io.StringReader;
import java.util.ArrayList;
import java.util.List;

public class SiwcResponseStreamTest {
    private static final class Delta { final String id,text; Delta(String id,String text){this.id=id;this.text=text;} }
    private static String read(String body,List<Delta> deltas) throws SiwcResponseStream.StreamFailure {
        return SiwcResponseStream.read(new StringReader(body),"req-1",(id,delta)->deltas.add(new Delta(id,delta)));
    }

    @Test public void parsesSingleEventInSingleChunk() throws Exception {
        List<String> events=new ArrayList<>();
        SiwcSseParser parser=new SiwcSseParser((event,data)->events.add(event+"|"+data));
        parser.feed("event: response.output_text.delta\ndata: {\"delta\":\"A\"}\n\n");parser.finish();
        assertEquals(1,events.size());assertEquals("response.output_text.delta|{\"delta\":\"A\"}",events.get(0));
    }

    @Test public void parsesEventSplitAcrossNetworkChunks() throws Exception {
        List<String> events=new ArrayList<>();SiwcSseParser parser=new SiwcSseParser((event,data)->events.add(data));
        parser.feed("event: response.output_text.delta\r");parser.feed("\ndata: {\"del");parser.feed("ta\":\"split\"}\r\n\r");parser.feed("\n");parser.finish();
        assertEquals(1,events.size());assertEquals("{\"delta\":\"split\"}",events.get(0));
    }

    @Test public void parsesSeveralEventsInOneChunk() throws Exception {
        List<String> events=new ArrayList<>();SiwcSseParser parser=new SiwcSseParser((event,data)->events.add(event));
        parser.feed("event: one\ndata: 1\n\nevent: two\ndata: 2\n\n");parser.finish();
        assertEquals(java.util.Arrays.asList("one","two"),events);
    }

    @Test public void supportsLfAndCrLfSeparators() throws Exception {
        List<String> events=new ArrayList<>();SiwcSseParser parser=new SiwcSseParser((event,data)->events.add(data));
        parser.feed("event: lf\ndata: a\n\nevent: crlf\r\ndata: b\r\n\r\n");parser.finish();
        assertEquals(java.util.Arrays.asList("a","b"),events);
    }

    @Test public void joinsMultipleDataLinesWithNewlines() throws Exception {
        List<String> events=new ArrayList<>();SiwcSseParser parser=new SiwcSseParser((event,data)->events.add(data));
        parser.feed("event: test\ndata: first\ndata: second\n\n");parser.finish();
        assertEquals("first\nsecond",events.get(0));
    }

    @Test public void dispatchesLastEventWithoutTrailingSeparator() throws Exception {
        List<Delta> deltas=new ArrayList<>();
        String text=read("event: response.output_text.delta\ndata: {\"delta\":\"last\"}\n"
                +"\nevent: response.completed\ndata: {}",deltas);
        assertEquals("last",text);assertEquals(1,deltas.size());
    }

    @Test public void ignoresUnknownSseEvent() throws Exception {
        List<Delta> deltas=new ArrayList<>();
        String text=read("event: response.some_future_event\ndata: not-json\n\n"
                +"event: response.completed\ndata: {}\n\n",deltas);
        assertEquals("",text);assertTrue(deltas.isEmpty());
    }

    @Test public void responseCompletedResolvesSuccessfully() throws Exception {
        List<Delta> deltas=new ArrayList<>();
        String text=read("event: response.output_text.delta\ndata: {\"delta\":\"one\"}\n\n"
                +"event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n",deltas);
        assertEquals("one",text);
    }

    @Test public void responseFailedReturnsSafeMessage() throws Exception {
        try {read("event: response.failed\ndata: {\"response\":{\"error\":{\"message\":\"generation failed\"}}}\n\n",new ArrayList<>());fail();}
        catch(SiwcResponseStream.StreamFailure failure){assertEquals(SiwcModels.API_ERROR,failure.code);assertEquals("generation failed",failure.getMessage());}
    }

    @Test public void errorEventReturnsSafeMessage() throws Exception {
        try {read("event: error\ndata: {\"error\":{\"message\":\"stream error\"}}\n\n",new ArrayList<>());fail();}
        catch(SiwcResponseStream.StreamFailure failure){assertEquals(SiwcModels.API_ERROR,failure.code);assertEquals("stream error",failure.getMessage());}
    }

    @Test public void malformedJsonInKnownEventIsRejected() throws Exception {
        try {read("event: response.output_text.delta\ndata: {bad json}\n\n",new ArrayList<>());fail();}
        catch(SiwcResponseStream.StreamFailure failure){assertEquals(SiwcModels.INVALID_RESPONSE,failure.code);}
    }

    @Test public void eofWithoutResponseCompletedIsRejected() throws Exception {
        List<Delta> deltas=new ArrayList<>();
        try {read("event: response.output_text.delta\ndata: {\"delta\":\"partial\"}\n\n",deltas);fail();}
        catch(SiwcResponseStream.StreamFailure failure){assertEquals(SiwcModels.INCOMPLETE_RESPONSE,failure.code);}
        assertEquals("partial",deltas.get(0).text);
    }

    @Test public void parallelRequestIdsRemainIndependentAndDeltasStayOrdered() throws Exception {
        List<Delta> events=new ArrayList<>();
        SiwcResponseStream.read(new StringReader("event: response.output_text.delta\ndata: {\"delta\":\"a\"}\n\n"
                +"event: response.output_text.delta\ndata: {\"delta\":\"b\"}\n\n"
                +"event: response.completed\ndata: {}\n\n"),"request-A",(id,delta)->events.add(new Delta(id,delta)));
        SiwcResponseStream.read(new StringReader("event: response.output_text.delta\ndata: {\"delta\":\"x\"}\n\n"
                +"event: response.completed\ndata: {}\n\n"),"request-B",(id,delta)->events.add(new Delta(id,delta)));
        assertEquals(3,events.size());assertEquals("request-A",events.get(0).id);assertEquals("a",events.get(0).text);
        assertEquals("request-A",events.get(1).id);assertEquals("b",events.get(1).text);
        assertEquals("request-B",events.get(2).id);assertEquals("x",events.get(2).text);
    }

    @Test public void streamRequestUsesSseHeadersAndExistingResponsesPayload() throws Exception {
        try(MockWebServer server=new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(200).setBody("event: response.completed\ndata: {}\n\n"));server.start();
            try(Response response=SiwcOAuthManager.executePromptStreamRequest(new OkHttpClient(),server.url("/v1/responses").toString(),"synthetic-access","gpt-test","hello")) {
                assertEquals(200,response.code());
            }
            RecordedRequest request=server.takeRequest();assertEquals("Bearer synthetic-access",request.getHeader("Authorization"));
            assertEquals("text/event-stream",request.getHeader("Accept"));assertEquals("application/json",request.getHeader("Content-Type"));
            JSONObject body=new JSONObject(request.getBody().readUtf8());assertEquals("gpt-test",body.getString("model"));
            assertEquals("hello",body.getJSONArray("input").getJSONObject(0).getString("content"));
            assertFalse(body.getBoolean("store"));assertTrue(body.getBoolean("stream"));
        }
    }

    @Test public void http401RefreshesOnceBeforeSseEventsBegin() throws Exception {
        try(MockWebServer server=new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(401).setBody("{\"error\":{\"message\":\"expired\"}}"));
            server.enqueue(new MockResponse().setResponseCode(200).setBody("event: response.output_text.delta\ndata: {\"delta\":\"new\"}\n\n"
                    +"event: response.completed\ndata: {}\n\n"));server.start();
            java.util.concurrent.atomic.AtomicInteger refreshes=new java.util.concurrent.atomic.AtomicInteger();
            Response response=SiwcOAuthManager.runWithOneUnauthorizedRetry("old-access",
                    token->SiwcOAuthManager.executePromptStreamRequest(new OkHttpClient(),server.url("/responses").toString(),token,"gpt-test","hello"),
                    ()->{refreshes.incrementAndGet();return "new-access";});
            List<Delta> deltas=new ArrayList<>();String text;
            try(Response open=response;java.io.InputStreamReader reader=new java.io.InputStreamReader(open.body().byteStream(),java.nio.charset.StandardCharsets.UTF_8)) {
                text=SiwcResponseStream.read(reader,"request-401",(id,delta)->deltas.add(new Delta(id,delta)));
            }
            RecordedRequest first=server.takeRequest(),second=server.takeRequest();
            assertEquals("Bearer old-access",first.getHeader("Authorization"));assertEquals("Bearer new-access",second.getHeader("Authorization"));
            assertEquals(1,refreshes.get());assertEquals("new",text);assertEquals(1,deltas.size());assertEquals("request-401",deltas.get(0).id);
        }
    }
}
