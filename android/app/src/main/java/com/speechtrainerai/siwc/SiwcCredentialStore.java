package com.speechtrainerai.siwc;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Keystore-backed AES-GCM envelope stored in one private preference entry. */
final class SiwcCredentialStore {
    interface Values { String get(); boolean put(String value); boolean remove(); }
    interface Crypto { byte[] encrypt(byte[] clear) throws Exception; byte[] decrypt(byte[] envelope) throws Exception; }
    private static final String KEY="siwc_credentials_v1";
    private final Values values; private final Crypto crypto;

    SiwcCredentialStore(Context context) {
        SharedPreferences p=context.getApplicationContext().getSharedPreferences("siwc_credentials",Context.MODE_PRIVATE);
        values=new Values(){ public String get(){return p.getString(KEY,null);} public boolean put(String v){return p.edit().putString(KEY,v).commit();} public boolean remove(){return p.edit().remove(KEY).commit();} };
        crypto=new KeystoreCrypto();
    }
    SiwcCredentialStore(Values values,Crypto crypto){this.values=values;this.crypto=crypto;}
    void saveCredentials(SiwcCredentials c) throws Exception {
        String encoded=hex(crypto.encrypt(c.toJson().toString().getBytes(StandardCharsets.UTF_8)));
        String previous=values.get();
        if(!values.put(encoded)) {
            // SharedPreferences.commit() can update its in-process map before reporting a disk error.
            // Restore the prior complete envelope so callers cannot observe a failed rotation.
            if(previous==null) values.remove(); else values.put(previous);
            throw new IOException("Could not save SIWC credentials.");
        }
    }
    SiwcCredentials loadCredentials() throws Exception {
        String stored=values.get(); if(stored==null)return null;
        byte[] envelope;
        try {envelope=unhex(stored);} catch(Exception e){throw new IOException("Stored credentials are malformed.",e);}
        if(envelope.length<29)throw new IOException("Stored credentials are incomplete.");
        try{return SiwcCredentials.fromJson(new String(crypto.decrypt(envelope),StandardCharsets.UTF_8));}
        catch(Exception e){throw new IOException("Stored credentials could not be authenticated.",e);}
    }
    void clearCredentials() throws IOException { if(!values.remove())throw new IOException("Could not clear SIWC credentials."); }
    private static String hex(byte[] bytes){char[] out=new char[bytes.length*2];final char[] h="0123456789abcdef".toCharArray();for(int i=0;i<bytes.length;i++){out[i*2]=h[(bytes[i]>>>4)&15];out[i*2+1]=h[bytes[i]&15];}return new String(out);}
    private static byte[] unhex(String value){if((value.length()&1)!=0)throw new IllegalArgumentException();byte[] out=new byte[value.length()/2];for(int i=0;i<out.length;i++){int a=Character.digit(value.charAt(i*2),16),b=Character.digit(value.charAt(i*2+1),16);if(a<0||b<0)throw new IllegalArgumentException();out[i]=(byte)((a<<4)|b);}return out;}

    private static final class KeystoreCrypto implements Crypto {
        private static final String ALIAS="SpeechTrainerAI.SIWC.credentials.v1";
        private SecretKey key() throws Exception {
            KeyStore ks=KeyStore.getInstance("AndroidKeyStore"); ks.load(null);
            java.security.Key existing=ks.getKey(ALIAS,null); if(existing instanceof SecretKey)return (SecretKey)existing;
            KeyGenerator g=KeyGenerator.getInstance("AES","AndroidKeyStore");
            g.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
            return g.generateKey();
        }
        public byte[] encrypt(byte[] clear) throws Exception {
            Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(Cipher.ENCRYPT_MODE,key());byte[] iv=c.getIV();
            if(iv==null||iv.length!=12)throw new IOException("Invalid Keystore IV.");
            byte[] data=c.doFinal(clear), out=new byte[iv.length+data.length];System.arraycopy(iv,0,out,0,iv.length);System.arraycopy(data,0,out,iv.length,data.length);return out;
        }
        public byte[] decrypt(byte[] envelope) throws Exception {
            if(envelope.length<29)throw new IOException("Invalid encrypted envelope.");
            byte[] iv=new byte[12], data=new byte[envelope.length-12];System.arraycopy(envelope,0,iv,0,12);System.arraycopy(envelope,12,data,0,data.length);
            Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,iv));return c.doFinal(data);
        }
    }
}
