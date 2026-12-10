// pocket-bridge: The Java debugger's parts: the pinned java-debug download, the small
// JDT LS bundle that starts it on a Unix socket, and the JDKs a program can run on.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// java-debug (Microsoft) is a JDT LS bundle; VS Code ships it inside its "Debugger for
// Java" extension. Maven Central stopped at 0.53.1 (2024-11), so the jar comes out of
// the extension's VSIX on Open VSX (a zip), pinned by the VSIX's sha256.
const JAVADEBUG = {
  version: '0.60.0', // the VSIX
  plugin: '0.53.2', // the jar inside it
  url: 'https://open-vsx.org/api/vscjava/vscode-java-debug/0.60.0/file/vscjava.vscode-java-debug-0.60.0.vsix',
  sha256: 'f09ebe358a7b08b3c17b21b8d8207b0649acad120eb6f1604dc4f15379f59d66',
  bytes: 3461057,
  entry: 'extension/server/com.microsoft.java.debug.plugin-0.53.2.jar',
  jarSha256: '14f6f52a313aaff242f26fa738546bd0da6d2015526d807828b5e18df2141136',
};

// java-debug's own way in (vscode.java.startDebugSession) opens a TCP port on every
// network address, takes any number of connections and never closes it; each one can
// launch programs as the language server's user. On a phone on Wi-Fi that port is open
// to the network. So we never call it: this bundle adds one command that opens a Unix
// socket in a folder only the bridge can enter, takes exactly one connection, removes
// the socket and runs the same DAP server on it. It is compiled on the phone by the
// JDK 21 the language server runs on (javac), against the language server's own jars.
const START_JAVA = `package pocketcode.debug;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.net.StandardProtocolFamily;
import java.net.UnixDomainSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.ServerSocketChannel;
import java.nio.channels.SocketChannel;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.List;

import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.jdt.ls.core.internal.IDelegateCommandHandler;
import org.osgi.framework.Bundle;
import org.osgi.framework.FrameworkUtil;

// Pocket Code: one java-debug session on a Unix socket (see lib/debug-java.js).
public class Start implements IDelegateCommandHandler {
  private static final String HOST = "com.microsoft.java.debug.plugin";
  private static final long ACCEPT_MS = 30000;

  @Override
  public Object executeCommand(String id, List<Object> args, IProgressMonitor monitor) throws Exception {
    if (!"pocket.debug.start".equals(id) || args == null || args.size() != 1 || !(args.get(0) instanceof String)) {
      throw new IllegalArgumentException("usage: pocket.debug.start <socket path>");
    }
    Path sock = Paths.get((String) args.get(0));
    if (!sock.isAbsolute()) throw new IllegalArgumentException("socket path must be absolute");
    Bundle host = null;
    for (Bundle b : FrameworkUtil.getBundle(Start.class).getBundleContext().getBundles()) {
      if (HOST.equals(b.getSymbolicName())) host = b;
    }
    if (host == null) throw new IllegalStateException("java-debug plugin is not loaded");
    if (host.getState() != Bundle.ACTIVE) host.start();
    // java-debug exports no packages: reach its classes through its own class loader.
    Class<?> factory = host.loadClass("com.microsoft.java.debug.plugin.internal.JdtProviderContextFactory");
    Class<?> context = host.loadClass("com.microsoft.java.debug.core.adapter.IProviderContext");
    Class<?> server = host.loadClass("com.microsoft.java.debug.core.adapter.ProtocolServer");
    Object ctx = factory.getMethod("createProviderContext").invoke(null);
    Constructor<?> make = server.getConstructor(InputStream.class, OutputStream.class, context);
    Method run = server.getMethod("run");

    Files.deleteIfExists(sock);
    ServerSocketChannel listen = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
    listen.bind(UnixDomainSocketAddress.of(sock));
    Thread t = new Thread(() -> {
      SocketChannel c = null;
      try {
        c = listen.accept();
      } catch (IOException e) {
        // closed by the timer below: nobody came
      } finally {
        try { listen.close(); } catch (IOException e) { /* gone */ }
        try { Files.deleteIfExists(sock); } catch (IOException e) { /* gone */ }
      }
      if (c == null) return;
      try {
        run.invoke(make.newInstance(new In(c), new Out(c), ctx));
      } catch (Throwable e) {
        System.err.println("pocket.debug: " + e);
      } finally {
        try { c.close(); } catch (IOException e) { /* gone */ }
      }
    }, "pocket-debug-session");
    t.setDaemon(true);
    t.start();
    Thread timer = new Thread(() -> {
      try { Thread.sleep(ACCEPT_MS); } catch (InterruptedException e) { return; }
      try { if (listen.isOpen()) listen.close(); } catch (IOException e) { /* gone */ }
    }, "pocket-debug-accept-timer");
    timer.setDaemon(true);
    timer.start();
    return sock.toString();
  }

  // Plain streams over the channel. Channels.newInputStream/newOutputStream share one
  // lock on a socket channel, so a blocked read would hold up every write.
  static final class In extends InputStream {
    private final SocketChannel c;
    In(SocketChannel c) { this.c = c; }
    @Override public int read() throws IOException {
      byte[] one = new byte[1];
      int n = read(one, 0, 1);
      return n < 0 ? -1 : one[0] & 0xff;
    }
    @Override public int read(byte[] b, int off, int len) throws IOException {
      if (len == 0) return 0;
      return c.read(ByteBuffer.wrap(b, off, len));
    }
    @Override public void close() throws IOException { c.close(); }
  }

  static final class Out extends OutputStream {
    private final SocketChannel c;
    Out(SocketChannel c) { this.c = c; }
    @Override public void write(int b) throws IOException { write(new byte[] { (byte) b }, 0, 1); }
    @Override public synchronized void write(byte[] b, int off, int len) throws IOException {
      ByteBuffer buf = ByteBuffer.wrap(b, off, len);
      while (buf.hasRemaining()) c.write(buf);
    }
    @Override public void close() throws IOException { c.close(); }
  }
}
`;

const START_MANIFEST = [
  'Manifest-Version: 1.0',
  'Bundle-ManifestVersion: 2',
  'Bundle-Name: Pocket Code debug start',
  'Bundle-SymbolicName: pocketcode.debug;singleton:=true',
  'Bundle-Version: 1.0.0',
  'Bundle-ActivationPolicy: lazy',
  'Require-Bundle: org.eclipse.jdt.ls.core,org.eclipse.equinox.common',
  'Import-Package: org.osgi.framework',
  'Require-Capability: osgi.ee;filter:="(&(osgi.ee=JavaSE)(version=17))"',
  '', '',
].join('\n');

const START_PLUGIN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<?eclipse version="3.4"?>
<plugin>
  <extension point="org.eclipse.jdt.ls.core.delegateCommandHandler">
    <delegateCommandHandler class="pocketcode.debug.Start">
      <command id="pocket.debug.start"/>
    </delegateCommandHandler>
  </extension>
</plugin>
`;

// The built jar's name carries this, so a changed source makes a new file, and a
// language server started with the old one is restarted (lsp.js javaServerFor).
const START_HASH = crypto.createHash('sha256').update(START_JAVA + START_MANIFEST + START_PLUGIN_XML).digest('hex').slice(0, 10);

// JDKs a program can run on: /usr/lib/jvm/java-N-openjdk-<arch> (what install.sh puts
// there; Ubuntu's java-1.8.0-... names are links to the same) and the language server's
// own JDK. { version (major), release (full), java (path) }, newest first.
function jdkRelease(home) {
  try {
    const m = /^JAVA_VERSION="([^"]+)"/m.exec(fs.readFileSync(path.join(home, 'release'), 'utf8'));
    return m ? m[1] : null;
  } catch { return null; }
}
function listJdks(extraJava) {
  const out = [];
  const seen = new Set();
  const add = (home) => {
    let real;
    try { real = fs.realpathSync(home); } catch { return; }
    if (seen.has(real)) return;
    const java = path.join(real, 'bin', 'java');
    try { fs.accessSync(java, fs.constants.X_OK); } catch { return; }
    // Ubuntu's JDK 8 has no release file: its folder name says it.
    const named = /(?:java-|jdk-?)(\d+)/.exec(path.basename(real)) || /(?:java-|jdk-?)(\d+)/.exec(path.basename(home));
    const release = jdkRelease(real) || (named ? named[1] : null);
    if (!release) return;
    const m = /^1\.(\d+)|^(\d+)/.exec(release);
    if (!m) return;
    seen.add(real);
    out.push({ version: Number(m[1] || m[2]), release, java });
  };
  try {
    for (const d of fs.readdirSync('/usr/lib/jvm').sort()) if (/^java-\d+-openjdk/.test(d)) add(path.join('/usr/lib/jvm', d));
  } catch { /* no system JDKs */ }
  if (extraJava) add(path.dirname(path.dirname(extraJava)));
  return out.sort((a, b) => b.version - a.version);
}

// The JDK `java` on PATH belongs to (what `jdk <version>` and mvn use), from a list.
function defaultJdk(jdks) {
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) continue;
    let real;
    try { real = fs.realpathSync(path.join(dir, 'java')); } catch { continue; }
    const hit = jdks.find((j) => real === j.java || real.startsWith(path.dirname(path.dirname(j.java)) + '/'));
    if (hit) return hit;
    return null;
  }
  return null;
}

module.exports = { JAVADEBUG, START_JAVA, START_MANIFEST, START_PLUGIN_XML, START_HASH, defaultJdk, listJdks };
