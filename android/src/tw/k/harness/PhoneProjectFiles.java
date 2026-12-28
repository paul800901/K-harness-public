package tw.k.harness;

import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileDescriptor;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.text.Normalizer;
import java.util.Arrays;
import java.util.Locale;
import java.util.UUID;
import java.util.regex.Pattern;

/** Only PhoneBackend uses this store, under its lock, inside the app's private directory. */
final class PhoneProjectFiles {
    static final int MAX_BYTES = 32 * 1024;
    private static final int MAX_FILES = 100;
    private static final Pattern UNSAFE_NAME = Pattern.compile("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}/\\\\:*?\"<>|]");
    private final File dir;
    private final Path staging;

    PhoneProjectFiles(File root, String projectId) throws Exception {
        if (!UUID.fromString(projectId).toString().equals(projectId))
            throw new IllegalArgumentException("手機專案識別碼無效。");
        dir = new File(root, projectId);
        if (!Files.isDirectory(root.getParentFile().toPath(), LinkOption.NOFOLLOW_LINKS)
                || !Files.isDirectory(root.toPath(), LinkOption.NOFOLLOW_LINKS)
                || !Files.isDirectory(dir.toPath(), LinkOption.NOFOLLOW_LINKS))
            throw new IllegalStateException("找不到手機專案的私有目錄。");
        // The staging name belongs to this store, outside the user-visible project.
        // After a crash an unfinished stage can be discarded. A published file has already moved.
        staging = new File(root, ".create-" + projectId).toPath();
        Files.deleteIfExists(staging);
    }

    private static String fold(String name) {
        return Normalizer.normalize(name, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
    }

    private static boolean validName(String name) {
        if (name == null || name.isEmpty() || !Normalizer.isNormalized(name, Normalizer.Form.NFC)
                || !StandardCharsets.UTF_8.newEncoder().canEncode(name)
                || name.getBytes(StandardCharsets.UTF_8).length > 255) return false;
        String folded = fold(name);
        if (folded.startsWith(".") || !folded.equals(folded.trim()) || UNSAFE_NAME.matcher(folded).find())
            return false;
        int dot = name.lastIndexOf('.');
        if (dot <= 0) return false;
        String suffix = name.substring(dot + 1).toLowerCase(Locale.ROOT);
        return suffix.equals("txt") || suffix.equals("md") || suffix.equals("csv") || suffix.equals("json");
    }

    private String[] entries() {
        String[] names = dir.list();
        if (names == null) throw new IllegalStateException("無法讀取手機專案的檔案清單。");
        return names;
    }

    static void checkName(String name) {
        if (!validName(name))
            throw new IllegalArgumentException("請使用單層一般檔名，副檔名限 .txt、.md、.csv 或 .json。");
    }

    private static boolean regular(StructStat stat) {
        return OsConstants.S_ISREG(stat.st_mode) && stat.st_nlink == 1 && stat.st_size <= MAX_BYTES;
    }

    JSONObject list() throws Exception {
        JSONArray files = new JSONArray();
        String[] names = entries();
        Arrays.sort(names);
        for (String name : names) {
            if (!validName(name)) continue;
            StructStat stat = Os.lstat(new File(dir, name).getPath());
            if (regular(stat)) files.put(PhoneCodex.obj("name",name,"bytes",stat.st_size));
        }
        return PhoneCodex.obj("files",files);
    }

    JSONObject read(String name) throws Exception {
        checkName(name);
        if (!Arrays.asList(entries()).contains(name)) throw new IllegalArgumentException("找不到這個專案檔案。");
        String path = new File(dir, name).getPath();
        if (!regular(Os.lstat(path))) throw new IllegalArgumentException("只可讀取 32 KiB 以內的一般專案檔案。");
        FileDescriptor fd = Os.open(path, OsConstants.O_RDONLY | OsConstants.O_NOFOLLOW | OsConstants.O_NONBLOCK, 0);
        try {
            StructStat stat = Os.fstat(fd);
            if (!regular(stat)) throw new IllegalArgumentException("只可讀取 32 KiB 以內的一般專案檔案。");
            byte[] bytes = new byte[(int)stat.st_size + 1];
            int used = 0;
            while (used < bytes.length) {
                int n = Os.read(fd,bytes,used,bytes.length-used);
                if (n == 0) break;
                used += n;
            }
            if (used != stat.st_size) throw new IllegalStateException("專案檔案大小已改變。");
            String text;
            try { text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes,0,used)).toString(); }
            catch (CharacterCodingException invalid) { throw new IllegalArgumentException("專案檔案不是有效的 UTF-8 文字。"); }
            return PhoneCodex.obj("name",name,"bytes",used,"text",text);
        } finally { Os.close(fd); }
    }

    JSONObject create(String name, String text) throws Exception {
        checkName(name);
        if (text == null) throw new IllegalArgumentException("需要提供檔案文字。");
        if (text.length() > MAX_BYTES) throw new IllegalArgumentException("專案檔案上限為 32 KiB。");
        ByteBuffer bytes;
        try { bytes = StandardCharsets.UTF_8.newEncoder().encode(CharBuffer.wrap(text)); }
        catch (CharacterCodingException invalid) { throw new IllegalArgumentException("檔案內容不是有效的 UTF-8 文字。"); }
        if (bytes.remaining() > MAX_BYTES) throw new IllegalArgumentException("專案檔案上限為 32 KiB。");
        String[] names = entries();
        String folded = fold(name);
        for (String existing : names) {
            if (fold(existing).equals(folded)) throw new FileAlreadyExistsException(name);
        }
        if (names.length >= MAX_FILES) throw new IllegalArgumentException("每個手機專案最多可存 100 個檔案。");
        try {
            try (FileChannel file = FileChannel.open(staging, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)) {
                while (bytes.hasRemaining()) file.write(bytes);
                file.force(true);
            }
            // Both locations are on the same app-private filesystem. Android does a rename here.
            // All app writers share the backend lock; move without REPLACE_EXISTING also checks the destination.
            Files.move(staging, new File(dir, name).toPath());
        } finally {
            Files.deleteIfExists(staging);
        }
        JSONObject saved = read(name);
        if (!text.equals(saved.getString("text"))) throw new IllegalStateException("已建立檔案，但內容無法核對。");
        saved.remove("text");
        return saved;
    }
}
