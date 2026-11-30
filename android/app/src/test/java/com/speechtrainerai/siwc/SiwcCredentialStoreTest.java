package com.speechtrainerai.siwc;

import static org.junit.Assert.*;
import org.junit.Test;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import java.security.SecureRandom;

public class SiwcCredentialStoreTest {
    static final class Memory implements SiwcCredentialStore.Values {
        String value; boolean failWrite,applyThenFail;
        public String get(){return value;} public boolean put(String v){if(applyThenFail){value=v;return false;}if(failWrite)return false;value=v;return true;} public boolean remove(){value=null;return true;}
    }
    static final class FakeCrypto implements SiwcCredentialStore.Crypto {
        final SecretKey key;
        FakeCrypto() throws Exception {KeyGenerator g=KeyGenerator.getInstance("AES");g.init(128);key=g.generateKey();}
        public byte[] encrypt(byte[] clear)throws Exception {Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(Cipher.ENCRYPT_MODE,key);byte[] iv=c.getIV(),body=c.doFinal(clear),out=new byte[iv.length+body.length];System.arraycopy(iv,0,out,0,iv.length);System.arraycopy(body,0,out,iv.length,body.length);return out;}
        public byte[] decrypt(byte[] in)throws Exception {if(in.length<29)throw new IllegalArgumentException();byte[]iv=Arrays.copyOf(in,12);Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(Cipher.DECRYPT_MODE,key,new GCMParameterSpec(128,iv));return c.doFinal(Arrays.copyOfRange(in,12,in.length));}
    }
    private SiwcCredentials credentials(String token,long expiry) {Set<String>s=new HashSet<>(Arrays.asList("openid","offline_access","chatgpt.tokens.use.direct"));return new SiwcCredentials(token,"refresh-test","id-test","Bearer",expiry,456L,s,"client-test","urn:uuid:host-test","subject-test","Test User","test@example.invalid",123456L);}

    @Test public void savesAndLoadsEveryFieldScopesAndExpiration() throws Exception {
        Memory m=new Memory(); SiwcCredentialStore store=new SiwcCredentialStore(m,new FakeCrypto()); SiwcCredentials expected=credentials("access-test",987654321L);
        store.saveCredentials(expected); SiwcCredentials got=store.loadCredentials();
        assertEquals(expected.accessToken,got.accessToken);assertEquals(expected.refreshToken,got.refreshToken);assertEquals(expected.idToken,got.idToken);
        assertEquals("Bearer",got.tokenType);assertEquals(expected.expiresAt,got.expiresAt);assertEquals(expected.earliestRefreshAt,got.earliestRefreshAt);assertEquals(expected.scopes,got.scopes);
        assertEquals(expected.clientId,got.clientId);assertEquals(expected.hostId,got.hostId);assertEquals(expected.subject,got.subject);
        assertEquals(expected.name,got.name);assertEquals(expected.email,got.email);assertEquals(expected.savedAt,got.savedAt);
        assertFalse(m.value.contains("access-test"));
    }
    @Test public void missingCredentialsReturnNull() throws Exception {assertNull(new SiwcCredentialStore(new Memory(),new FakeCrypto()).loadCredentials());}
    @Test public void damagedEnvelopeAndWrongIvAreRejectedWithoutDeletingStoredValue() throws Exception {
        Memory m=new Memory(); FakeCrypto crypto=new FakeCrypto(); SiwcCredentialStore store=new SiwcCredentialStore(m,crypto);store.saveCredentials(credentials("access-test",100));
        char last=m.value.charAt(m.value.length()-1);m.value=m.value.substring(0,m.value.length()-1)+(last=='0'?'1':'0');String before=m.value;
        try{store.loadCredentials();fail();}catch(java.io.IOException expected){} assertEquals(before,m.value);
        m.value="000000000000000000000000";
        try{store.loadCredentials();fail();}catch(java.io.IOException expected){}
    }
    @Test public void writeFailurePreservesPreviousSessionAndReplacementIsAtomic() throws Exception {
        Memory m=new Memory();SiwcCredentialStore store=new SiwcCredentialStore(m,new FakeCrypto());store.saveCredentials(credentials("old",100));String previous=m.value;
        m.failWrite=true;try{store.saveCredentials(credentials("new",200));fail();}catch(java.io.IOException expected){}assertEquals(previous,m.value);
        m.failWrite=false;m.applyThenFail=true;try{store.saveCredentials(credentials("new",200));fail();}catch(java.io.IOException expected){}assertEquals(previous,m.value);
        m.applyThenFail=false;
        store.saveCredentials(credentials("new",200));assertEquals("new",store.loadCredentials().accessToken);
    }
    @Test public void clearRemovesSession() throws Exception {Memory m=new Memory();SiwcCredentialStore store=new SiwcCredentialStore(m,new FakeCrypto());store.saveCredentials(credentials("test",100));store.clearCredentials();assertNull(store.loadCredentials());}
    @Test public void rotatedRefreshTokenReplacesOldTokenInRestoredSession() throws Exception {
        Memory m=new Memory();SiwcCredentialStore store=new SiwcCredentialStore(m,new FakeCrypto());
        store.saveCredentials(credentials("old-access",100));SiwcCredentials old=store.loadCredentials();
        SiwcCredentials rotated=new SiwcCredentials("new-access","rotated-refresh","new-id","Bearer",200,0,old.scopes,
                old.clientId,old.hostId,old.subject,old.name,old.email,789L);
        store.saveCredentials(rotated);SiwcCredentials restored=store.loadCredentials();
        assertEquals("new-access",restored.accessToken);assertEquals("rotated-refresh",restored.refreshToken);assertEquals(200,restored.expiresAt);
    }
}
