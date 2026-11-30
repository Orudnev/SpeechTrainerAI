package com.speechtrainerai.siwc;

import static org.junit.Assert.*;
import okhttp3.OkHttpClient;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.json.JSONObject;
import org.junit.Test;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

public class SiwcRefreshTest {
    @Test public void validAccessTokenDoesNotNeedRefreshAndNearExpiryDoes() {
        long now=10_000_000L;
        assertFalse(SiwcOAuthManager.shouldRefresh(now,now+60_001,0));
        assertTrue(SiwcOAuthManager.shouldRefresh(now,now+60_000,0));
        assertTrue(SiwcOAuthManager.shouldRefresh(now,now-1,0));
    }

    @Test public void earliestRefreshAtDefersRefreshUntilAllowed() {
        long now=1_700_000_000_000L;
        assertFalse(SiwcOAuthManager.shouldRefresh(now,now+20_000,now+10_000));
        assertTrue(SiwcOAuthManager.shouldRefresh(now+10_000,now+20_000,now+10_000));
        assertEquals(now+10_000,SiwcOAuthManager.parseEarliestRefreshAt((now+10_000)/1000));
        assertEquals(now+10_000,SiwcOAuthManager.parseEarliestRefreshAt(Long.toString(now+10_000)));
    }

    @Test public void refreshRequestUsesRequiredFieldsWithoutScopeAndReturnsRotatedCredentials() throws Exception {
        try(MockWebServer server=new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(200).setBody("{\"access_token\":\"new-access\",\"refresh_token\":\"rotated-refresh\",\"id_token\":\"new-id\",\"token_type\":\"Bearer\",\"expires_in\":3600,\"scope\":\"openid email\",\"earliest_refresh_at\":1700000000}"));server.start();
            JSONObject response=SiwcOAuthManager.executeRefreshRequest(new OkHttpClient(),server.url("/oauth/token").toString(),"issued-client","old-refresh");
            RecordedRequest request=server.takeRequest();assertEquals("POST",request.getMethod());
            assertEquals("application/x-www-form-urlencoded",request.getHeader("Content-Type").split(";")[0]);
            String form=request.getBody().readUtf8();assertTrue(form.contains("grant_type=refresh_token"));assertTrue(form.contains("client_id=issued-client"));
            assertTrue(form.contains("refresh_token=old-refresh"));assertTrue(form.contains("resource=https%3A%2F%2Fapi.openai.com%2Fv1"));assertFalse(form.contains("scope="));
            assertEquals("new-access",response.getString("access_token"));assertEquals("rotated-refresh",response.getString("refresh_token"));
        }
    }

    @Test public void invalidGrantRequiresSignInButInvalidClientKeepsCredentials() throws Exception {
        try(MockWebServer server=new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(400).setBody("{\"error\":\"invalid_grant\"}"));
            server.enqueue(new MockResponse().setResponseCode(401).setBody("{\"error\":\"invalid_client\"}"));server.start();
            try {SiwcOAuthManager.executeRefreshRequest(new OkHttpClient(),server.url("/").toString(),"client","refresh");fail();}
            catch(SiwcOAuthManager.RefreshFailure e){assertEquals(SiwcModels.REAUTH_REQUIRED,e.code);}
            try {SiwcOAuthManager.executeRefreshRequest(new OkHttpClient(),server.url("/").toString(),"client","refresh");fail();}
            catch(SiwcOAuthManager.RefreshFailure e){assertEquals(SiwcModels.CLIENT_CONFIGURATION_ERROR,e.code);}
        }
    }

    @Test public void temporaryRefreshFailureAndHttp403DoNotTriggerRetryOrSessionInvalidation() throws Exception {
        try(MockWebServer server=new MockWebServer()) {
            server.enqueue(new MockResponse().setResponseCode(503).setBody("{\"error\":\"temporarily_unavailable\"}"));server.start();
            try {SiwcOAuthManager.executeRefreshRequest(new OkHttpClient(),server.url("/").toString(),"client","refresh");fail();}
            catch(SiwcOAuthManager.RefreshFailure e){assertEquals(SiwcModels.TOKEN_REFRESH_TEMPORARY,e.code);}
        }
        assertTrue(SiwcOAuthManager.shouldRetryUnauthorized(401));
        assertFalse(SiwcOAuthManager.shouldRetryUnauthorized(403));
    }

    @Test public void parallelRefreshCallersShareOneRefreshResult() throws Exception {
        Object lock=new Object();AtomicInteger refreshes=new AtomicInteger();AtomicReference<String> current=new AtomicReference<>("expired");
        AtomicReference<String> firstResult=new AtomicReference<>(),secondResult=new AtomicReference<>();AtomicReference<Throwable> failure=new AtomicReference<>();
        CountDownLatch ready=new CountDownLatch(2),start=new CountDownLatch(1),done=new CountDownLatch(2);
        Runnable first=()->{try{ready.countDown();start.await();firstResult.set(SiwcOAuthManager.runSingleFlight(lock,()->{
                    if("expired".equals(current.get())){refreshes.incrementAndGet();current.set("rotated-access");}
                    return current.get();}));
            }catch(Throwable e){failure.set(e);}finally{done.countDown();}};
        Runnable second=()->{try{ready.countDown();start.await();secondResult.set(SiwcOAuthManager.runSingleFlight(lock,()->{
                    if("expired".equals(current.get())){refreshes.incrementAndGet();current.set("rotated-access");}
                    return current.get();}));
            }catch(Throwable e){failure.set(e);}finally{done.countDown();}};
        new Thread(first).start();new Thread(second).start();ready.await();start.countDown();done.await();
        if(failure.get()!=null)throw new AssertionError(failure.get());
        assertEquals("rotated-access",firstResult.get());assertEquals("rotated-access",secondResult.get());
        assertEquals(1,refreshes.get());
    }

    @Test public void unauthorizedApiRequestRefreshesAndRetriesExactlyOnce() throws Exception {
        AtomicInteger calls=new AtomicInteger(),refreshes=new AtomicInteger();
        String result=SiwcOAuthManager.runWithOneUnauthorizedRetry("old",token->{
            calls.incrementAndGet();if("old".equals(token))throw new SiwcOAuthManager.ApiFailure("API_ERROR","unauthorized",401);return "ok";
        },()->{refreshes.incrementAndGet();return "new";});
        assertEquals("ok",result);assertEquals(2,calls.get());assertEquals(1,refreshes.get());
    }

    @Test public void forbiddenApiRequestDoesNotRefreshOrRetry() throws Exception {
        AtomicInteger calls=new AtomicInteger(),refreshes=new AtomicInteger();
        try {SiwcOAuthManager.runWithOneUnauthorizedRetry("token",token->{calls.incrementAndGet();throw new SiwcOAuthManager.ApiFailure("API_ERROR","forbidden",403);},()->{refreshes.incrementAndGet();return "new";});fail();}
        catch(SiwcOAuthManager.ApiFailure expected){assertEquals(403,expected.httpStatus);}
        assertEquals(1,calls.get());assertEquals(0,refreshes.get());
    }

    @Test public void secondUnauthorizedResponseIsReturnedWithoutAnotherRefresh() throws Exception {
        AtomicInteger calls=new AtomicInteger(),refreshes=new AtomicInteger();
        try {SiwcOAuthManager.runWithOneUnauthorizedRetry("old",token->{calls.incrementAndGet();throw new SiwcOAuthManager.ApiFailure("API_ERROR","unauthorized",401);},()->{refreshes.incrementAndGet();return "new";});fail();}
        catch(SiwcOAuthManager.ApiFailure expected){assertEquals(401,expected.httpStatus);}
        assertEquals(2,calls.get());assertEquals(1,refreshes.get());
    }
}
