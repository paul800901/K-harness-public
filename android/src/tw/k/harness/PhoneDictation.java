package tw.k.harness;

import android.app.Activity;
import android.content.Intent;
import android.media.AudioFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.webkit.WebView;
import org.json.JSONObject;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;

/** One foreground phone recording. No model tools, project files or conversation history. */
final class PhoneDictation {
    private final Activity activity;
    private final WebView web;
    private final String id;
    private final String channelId=java.util.UUID.randomUUID().toString();
    private final boolean gpt;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final StringBuilder segments = new StringBuilder();
    private SpeechRecognizer recognizer;
    private boolean ready, used, closed;
    private String language="cmn-Hant-TW";

    PhoneDictation(Activity activity,WebView web,String id,boolean gpt) {
        this.activity=activity;
        this.web=web;
        this.id=id;
        this.gpt=gpt;
    }

    boolean matches(String token) { return !closed && id.equals(token); }

    void deliver(String type,String value) {
        if (!closed) event(web,id,type,value);
    }

    static void event(WebView web,String id,String type,String value) {
        web.evaluateJavascript("window.dispatchEvent(new CustomEvent('k-phone-voice',{detail:{id:"+
                JSONObject.quote(id)+",type:"+JSONObject.quote(type)+",value:"+JSONObject.quote(value)+"}}))",null);
    }

    void prepare() {
        try {
            if (gpt) {
                String why=new PhoneTermux(activity).unavailable();
                if (why!=null) { fail(why); return; }
                prepared();
            } else if (Build.VERSION.SDK_INT<33) {
                fail("手機離線聽寫需要 Android 13 以上版本。");
            } else if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)) {
                fail("手機沒有可用的離線語音引擎，未開始錄音。");
            } else {
                recognizer=SpeechRecognizer.createOnDeviceSpeechRecognizer(activity);
                checkLanguage();
            }
        } catch (RuntimeException e) { fail("手機無法啟動聽寫，未開始錄音。"); }
    }

    private void prepared() {
        if (closed || ready) return;
        ready=true;
        web.setKeepScreenOn(true);
        deliver("ready","");
    }

    @android.annotation.TargetApi(33)
    private void checkLanguage() {
        Intent query=new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE,"zh-TW")
                .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE,true);
        recognizer.checkRecognitionSupport(query,activity.getMainExecutor(),new android.speech.RecognitionSupportCallback() {
            @Override public void onSupportResult(android.speech.RecognitionSupport support) {
                if (closed || ready) return;
                for (String tag : support.getInstalledOnDeviceLanguages()) {
                    if (tag.matches("(?i)(cmn|zh)(-Hant)?-TW")) {
                        language=tag;
                        prepared();
                        return;
                    }
                }
                fail("手機尚未安裝臺灣華語離線模型，請先在語音設定下載。");
            }

            @Override public void onError(int code) {
                // Some device-only engines do not implement the optional language query.
                if (code==SpeechRecognizer.ERROR_CANNOT_CHECK_SUPPORT) prepared();
                else fail("手機無法確認臺灣華語離線模型，未開始錄音。");
            }
        });
    }

    void process(String data) {
        if (!ready || used || closed) return;
        used=true;
        try {
            if (gpt) {
                if (!data.startsWith("v=0") || data.length()>65536) throw new IllegalArgumentException();
                PhoneTermux driver=new PhoneTermux(activity);
                String why=driver.unavailable();
                if (why!=null) { fail(why); return; }
                JSONObject channel=PhoneScreenConnection.forDictation(channelId,
                        sdp->main.post(()->{
                            if (sdp!=null) deliver("answer",sdp);
                            else deliver("error","手機 GPT 聽寫未能連線，請確認 Termux 的 ChatGPT 訂閱登入與網路。");
                        }));
                driver.dispatch(PhoneCodex.obj("id",channelId,"op","dictate","provider","gpt","sdp",data,"address",channel));
            } else {
                if (data.length()>12800100) throw new IllegalArgumentException();
                byte[] wav=android.util.Base64.decode(data,android.util.Base64.NO_WRAP);
                speech=new PhoneSpeech(wav);
                recording=wav;
                nextPart();
            }
        } catch (Exception e) {
            fail(gpt?"手機 GPT 聽寫無法啟動，請確認 Termux。":"手機離線辨識無法啟動，錄音未上傳。");
        }
    }

    private byte[] recording;
    private PhoneSpeech speech;
    private int index;
    private Part current;

    private void nextPart() {
        if (closed) return;
        try {
            if (recognizer==null) recognizer=SpeechRecognizer.createOnDeviceSpeechRecognizer(activity);
            current=new Part();
            recognizer.setRecognitionListener(current);
            current.start(recording,index==0?PhoneSpeech.HEADER:speech.ends.get(index-1),speech.ends.get(index));
        } catch (IOException | RuntimeException e) {
            fail("手機離線辨識無法啟動，錄音未上傳。");
        }
    }

    private void releasePart() {
        Part part=current;
        current=null;
        if (recognizer!=null) recognizer.destroy();
        recognizer=null;
        if (part!=null) {
            main.removeCallbacks(part.timeout);
            for (ParcelFileDescriptor fd:part.pipe) try { fd.close(); } catch(IOException ignored) {}
        }
    }

    void close() {
        if (closed) return;
        closed=true;
        web.setKeepScreenOn(false);
        main.removeCallbacksAndMessages(null);
        if (gpt) PhoneScreenConnection.revoke(channelId);
        releasePart();
        recording=null;
    }

    private void fail(String error) {
        deliver("error",error);
        close();
    }

    // Bind each callback and writer to one request. Late callbacks must never finish
    // a different part, and a failed part must never submit the preceding text.
    private final class Part implements RecognitionListener {
        final ParcelFileDescriptor[] pipe;
        final int before=segments.length();
        final Runnable timeout=()->error("手機尚未回傳完整聽寫。");
        volatile boolean written;

        Part() throws IOException { pipe=ParcelFileDescriptor.createPipe(); }

        void error(String message) {
            if (current==this) fail(message);
        }

        @android.annotation.TargetApi(33)
        void start(byte[] wav,int start,int end) {
            Intent request=new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE,language)
                .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE,true)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE,pipe[0])
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT,1)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING,AudioFormat.ENCODING_PCM_16BIT)
                .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE,16000)
                .putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION,RecognizerIntent.EXTRA_AUDIO_SOURCE);
            recognizer.startListening(request);
            new Thread(()->{
                try (OutputStream out=new ParcelFileDescriptor.AutoCloseOutputStream(pipe[1])) {
                    out.write(wav,start,end-start);
                    out.write(new byte[32000]);
                    written=true;
                } catch (IOException e) {
                    main.post(()->error("手機未完整讀取這段錄音。"));
                }
            },"k-phone-dictation").start();
            main.postDelayed(timeout,30000L+(end-start)/32);
        }

        @Override public void onSegmentResults(Bundle result) {
            if (current!=this) return;
            ArrayList<String> words=result.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
            // The engine may emit an extra empty event for trailing silence. Require
            // text from each request at session end, not from every callback.
            if (words==null || words.isEmpty() || words.get(0)==null || words.get(0).trim().isEmpty()) return;
            segments.append(words.get(0));
        }
        @Override public void onEndOfSegmentedSession() {
            if (current!=this) return;
            if (!written || (segments.length()==before && !speech.mayBeClick(index))) {
                error("有一段沒有辨識到語音，未送出。");
                return;
            }
            releasePart();
            if (++index<speech.ends.size()) {
                main.post(PhoneDictation.this::nextPart);
                return;
            }
            if (segments.length()==0) { fail("沒有辨識到語音。"); return; }
            deliver("text",segments.toString());
            close();
        }
        @Override public void onResults(Bundle result) {
            error("這支手機的離線引擎不支援分段錄音辨識，未採用結果。");
        }
        @Override public void onError(int code) {
            if (current!=this) return;
            if ((code==SpeechRecognizer.ERROR_NO_MATCH || code==SpeechRecognizer.ERROR_SPEECH_TIMEOUT)
                    && segments.length()==before && speech.mayBeClick(index)) {
                onEndOfSegmentedSession();
                return;
            }
            error(switch(code) {
                case 12,13 -> "手機缺少臺灣華語離線模型，錄音未上傳。";
                case 9 -> "請在手機設定允許 K 使用麥克風。";
                case 7,6 -> "有一段沒有辨識到語音，未送出。";
                default -> "手機離線辨識失敗，錄音未上傳。";
            });
        }
        @Override public void onReadyForSpeech(Bundle params) {}
        @Override public void onBeginningOfSpeech() {}
        @Override public void onRmsChanged(float rms) {}
        @Override public void onBufferReceived(byte[] buffer) {}
        @Override public void onEndOfSpeech() {}
        @Override public void onPartialResults(Bundle partial) {}
        @Override public void onEvent(int type,Bundle params) {}
    }
}
