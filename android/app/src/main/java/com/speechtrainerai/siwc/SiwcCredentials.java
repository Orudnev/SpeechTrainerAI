package com.speechtrainerai.siwc;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.HashSet;
import java.util.Set;

/** Complete, verified SIWC session persisted as one encrypted value. */
final class SiwcCredentials {
    final String accessToken, refreshToken, idToken, tokenType, clientId, hostId, subject, name, email;
    final long expiresAt, earliestRefreshAt, savedAt;
    final Set<String> scopes;

    SiwcCredentials(String accessToken, String refreshToken, String idToken, String tokenType,
                    long expiresAt, long earliestRefreshAt, Set<String> scopes, String clientId, String hostId,
                    String subject, String name, String email, long savedAt) {
        this.accessToken=accessToken; this.refreshToken=refreshToken; this.idToken=idToken;
        this.tokenType=tokenType; this.expiresAt=expiresAt; this.earliestRefreshAt=earliestRefreshAt; this.scopes=new HashSet<>(scopes);
        this.clientId=clientId; this.hostId=hostId; this.subject=subject;
        this.name=name; this.email=email; this.savedAt=savedAt;
    }

    JSONObject toJson() throws Exception {
        JSONObject o=new JSONObject().put("version",1).put("access_token",accessToken).put("refresh_token",refreshToken)
                .put("id_token",idToken).put("token_type",tokenType).put("expires_at",expiresAt).put("earliest_refresh_at",earliestRefreshAt)
                .put("client_id",clientId).put("ext_agent_host_id",hostId).put("sub",subject).put("saved_at",savedAt);
        if(name!=null)o.put("name",name); if(email!=null)o.put("email",email);
        JSONArray a=new JSONArray(); for(String s:scopes)a.put(s); o.put("scopes",a); return o;
    }

    static SiwcCredentials fromJson(String raw) throws Exception {
        JSONObject o=new JSONObject(raw); JSONArray a=o.getJSONArray("scopes"); Set<String> scopes=new HashSet<>();
        for(int i=0;i<a.length();i++) scopes.add(a.getString(i));
        SiwcCredentials c=new SiwcCredentials(o.getString("access_token"),o.getString("refresh_token"),
                o.getString("id_token"),o.getString("token_type"),o.getLong("expires_at"),o.optLong("earliest_refresh_at",0),scopes,
                o.getString("client_id"),o.getString("ext_agent_host_id"),o.getString("sub"),
                o.optString("name",null),o.optString("email",null),o.getLong("saved_at"));
        if(o.optInt("version")!=1 || empty(c.accessToken)||empty(c.refreshToken)||empty(c.idToken)
                ||empty(c.tokenType)||empty(c.clientId)||empty(c.hostId)||empty(c.subject)||c.expiresAt<=0||c.savedAt<=0)
            throw new IllegalArgumentException("Incomplete credentials");
        return c;
    }
    private static boolean empty(String s){return s==null||s.trim().isEmpty();}
}
