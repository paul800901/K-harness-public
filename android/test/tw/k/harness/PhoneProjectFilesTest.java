package tw.k.harness;

import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;

/** Runs against the emulator test's private, disposable project. */
final class PhoneProjectFilesTest {
    private interface Checked { void run() throws Exception; }
    private static int checks;

    private static void check(boolean value, String label) {
        if (!value) throw new AssertionError(label);
        checks++;
    }

    private static void rejected(Checked op, String label) throws Exception {
        try { op.run(); }
        catch (IllegalArgumentException | IllegalStateException | FileAlreadyExistsException expected) { checks++; return; }
        throw new AssertionError(label);
    }

    public static void main(String[] args) throws Exception {
        names();
        System.out.println("phone project filenames: "+checks+" checks passed");
    }

    private static void names() throws Exception {
        for (String bad : Arrays.asList(".hidden.txt","../x.md","dir/x.txt","dir\\x.md","a:stream.txt","x.exe",
                "e\u0301.md","\u202E.txt","Ａ／Ｂ.txt","\uD800.txt"," name.txt","name.txt "))
            rejected(()->PhoneProjectFiles.checkName(bad),"unsafe name accepted");
        for (String good : Arrays.asList("筆記.md","成果 2.TXT","𠮷.csv","表格【完整版】.JSON")) {
            PhoneProjectFiles.checkName(good);
            checks++;
        }
    }

    static void run(File root, String project) throws Exception {
        names();
        PhoneProjectFiles files = new PhoneProjectFiles(root,project);
        Path dir = new File(root,project).toPath();
        rejected(()->files.create("invalid.txt","\uD800"),"unpaired surrogate");
        rejected(()->files.create("large.csv",new String(new char[10923]).replace('\0','字')),"over byte limit");
        files.create("Ａ筆記.MD","");
        rejected(()->files.create("a筆記.md","change"),"compatible spelling would alias");
        check(files.read("Ａ筆記.MD").getString("text").isEmpty(),"empty file and uppercase extension");
        Files.write(dir.resolve("bad.txt"),new byte[]{(byte)0xc0,(byte)0xaf});
        rejected(()->files.read("bad.txt"),"invalid bytes decoded as replacement");
        Path target = root.toPath().resolve("outside-fixture");
        Files.write(target,"outside".getBytes(StandardCharsets.UTF_8));
        for (String name : Arrays.asList("symlink.txt","hardlink.txt","dangling.txt")) {
            try {
                String path = dir.resolve(name).toString();
                if ("hardlink.txt".equals(name)) Os.link(target.toString(),path);
                else Os.symlink(("dangling.txt".equals(name) ? dir.resolve("absent.txt") : target).toString(),path);
            } catch (ErrnoException denied) {
                if (denied.errno != OsConstants.EACCES && denied.errno != OsConstants.EPERM) throw denied;
                System.out.println("phone project file fixture unavailable: "+name+" (errno "+denied.errno+")");
                continue;
            }
            rejected(()->files.read(name),"link read");
            rejected(()->files.create(name,"write"),"link overwrite");
            check(!files.list().toString().contains(name),"link listed");
        }
        check(new String(Files.readAllBytes(target),StandardCharsets.UTF_8).equals("outside"),"linked data intact");
        // Model process death before and immediately after atomic publication.
        Path staging = root.toPath().resolve(".create-"+project);
        Files.write(staging,new byte[]{65});
        new PhoneProjectFiles(root,project);
        check(!Files.exists(staging) && !Files.exists(dir.resolve("interrupted.txt")),"unfinished stage remains unpublished");
        Files.write(staging,new byte[]{66});
        Files.move(staging,dir.resolve("published.txt"));
        check(new PhoneProjectFiles(root,project).read("published.txt").getString("text").equals("B"),"published file survives stage cleanup");
        int used = dir.toFile().list().length;
        for (int i = used; i < 100; i++) files.create("limit-"+i+".json","{}");
        rejected(()->files.create("overflow.txt",""),"file count limit");
        check(dir.toFile().list().length == 100,"quota leaves no partial file");
        System.out.println("phone project files: "+checks+" checks passed");
    }
}
