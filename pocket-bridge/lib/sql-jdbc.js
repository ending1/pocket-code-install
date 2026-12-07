// pocket-bridge: the JDBC helper, for databases without a JavaScript driver (Oracle 11g
// and older, Tibero, ...). A small Java 8 program, built on the phone with javac the first
// time it is needed. It speaks one JSON object per line on stdin/stdout:
//   {"id":1,"op":"open","url":"jdbc:oracle:thin:@//h:1521/svc","user":"u","password":"p",
//    "readOnly":true,"oracle":true,"jarDir":"/root/.pocket-sql/jdbc","driverClass":null}
//   {"id":2,"op":"query","sql":"select ...","maxRows":500,"timeoutSec":30,"rollback":true}
//   (rollback: a read outside a transaction, rolled back afterwards; Oracle: in a read-only transaction)
//   {"id":3,"op":"commit"} {"op":"rollback"} {"op":"tables"} {"op":"columns","table":"T"}
//   {"op":"cancel"}   (read at once, while a query runs)   {"op":"close"}
// Answers {"id":n,"ok":true,...} or {"id":n,"ok":false,"error":"...","code":n,"sqlState":"..."}.
// The driver jars are the user's (their licences do not let us ship them).
'use strict';
const crypto = require('crypto');

const JAVA = String.raw`package pocketcode.sql;

import java.io.*;
import java.math.BigDecimal;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.sql.*;
import java.util.*;
import java.util.concurrent.*;

public final class Helper {
  static final int CELL_MAX = 4096;
  static final PrintStream OUT;
  static {
    PrintStream o = null;
    try { o = new PrintStream(new FileOutputStream(FileDescriptor.out), true, "UTF-8"); } catch (Exception e) { o = System.out; }
    OUT = o;
  }
  static Connection conn;
  static boolean readOnly = true, oracle = false, tibero = false;
  static volatile Statement running;
  static Savepoint savepoint;
  static final ExecutorService WORK = Executors.newSingleThreadExecutor(r -> { Thread t = new Thread(r, "work"); t.setDaemon(true); return t; });

  public static void main(String[] a) throws Exception {
    System.setOut(new PrintStream(new OutputStream() { public void write(int b) {} })); // drivers that print
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    String line;
    while ((line = in.readLine()) != null) {
      if (line.trim().isEmpty()) continue;
      final Map<String, Object> req;
      try { req = asMap(new Json(line).value()); } catch (Exception e) { send(err(null, "bad request: " + e.getMessage())); continue; }
      String op = str(req.get("op"));
      if ("cancel".equals(op)) {
        Statement s = running;
        if (s != null) try { s.cancel(); } catch (Exception e) { /* finished meanwhile */ }
        continue;
      }
      if ("close".equals(op)) break;
      WORK.submit(() -> { send(handle(req)); });
    }
    WORK.shutdown();
    WORK.awaitTermination(5, TimeUnit.SECONDS);
    if (conn != null) try { conn.rollback(); conn.close(); } catch (Exception e) { /* gone */ }
    System.exit(0);
  }

  static Map<String, Object> handle(Map<String, Object> req) {
    Object id = req.get("id");
    String op = str(req.get("op"));
    try {
      Map<String, Object> r = new LinkedHashMap<>();
      r.put("id", id); r.put("ok", true);
      if ("open".equals(op)) open(req, r);
      else if (conn == null) throw new SQLException("not connected");
      else if ("query".equals(op)) query(req, r);
      else if ("explain".equals(op)) explain(req, r);
      else if ("commit".equals(op)) { savepoint = null; conn.commit(); }
      else if ("rollback".equals(op)) { savepoint = null; conn.rollback(); }
      else if ("savepoint".equals(op)) savepoint = conn.setSavepoint();
      else if ("undoSavepoint".equals(op)) { if (savepoint != null) conn.rollback(savepoint); savepoint = null; }
      else if ("releaseSavepoint".equals(op)) { if (savepoint != null) try { conn.releaseSavepoint(savepoint); } catch (SQLFeatureNotSupportedException e) { /* kept until the end */ } savepoint = null; }
      else if ("tables".equals(op)) tables(r);
      else if ("columns".equals(op)) columns(str(req.get("table")), r);
      else if ("indexes".equals(op)) indexes(str(req.get("table")), r);
      else throw new IllegalArgumentException("unknown op " + op);
      return r;
    } catch (SQLException e) {
      Map<String, Object> r = err(id, msg(e));
      r.put("code", e.getErrorCode()); r.put("sqlState", e.getSQLState());
      return r;
    } catch (Throwable e) {
      return err(id, msg(e));
    }
  }

  static void open(Map<String, Object> req, Map<String, Object> r) throws Exception {
    String url = str(req.get("url"));
    readOnly = !Boolean.FALSE.equals(req.get("readOnly"));
    oracle = Boolean.TRUE.equals(req.get("oracle"));
    tibero = Boolean.TRUE.equals(req.get("tibero"));
    List<URL> jars = new ArrayList<>();
    File dir = new File(str(req.get("jarDir")));
    File[] files = dir.listFiles();
    if (files != null) { Arrays.sort(files); for (File f : files) if (f.isFile() && f.getName().toLowerCase().endsWith(".jar")) jars.add(f.toURI().toURL()); }
    if (jars.isEmpty()) throw new IllegalStateException("no JDBC driver jar in " + dir);
    ClassLoader cl = new URLClassLoader(jars.toArray(new URL[0]), Helper.class.getClassLoader());
    Driver driver = null;
    String cls = str(req.get("driverClass"));
    if (!cls.isEmpty()) driver = (Driver) cl.loadClass(cls).getDeclaredConstructor().newInstance();
    if (driver == null) {
      try { for (Driver d : ServiceLoader.load(Driver.class, cl)) if (d.acceptsURL(url)) { driver = d; break; } } catch (Throwable e) { /* a broken jar */ }
    }
    if (driver == null) {
      for (String c : new String[] { "oracle.jdbc.OracleDriver", "oracle.jdbc.driver.OracleDriver", "com.tmax.tibero.jdbc.TbDriver", "org.h2.Driver", "org.postgresql.Driver", "com.mysql.cj.jdbc.Driver", "org.mariadb.jdbc.Driver", "cubrid.jdbc.driver.CUBRIDDriver" }) {
        try { Driver d = (Driver) cl.loadClass(c).getDeclaredConstructor().newInstance(); if (d.acceptsURL(url)) { driver = d; break; } } catch (Throwable e) { /* not this one */ }
      }
    }
    if (driver == null) throw new IllegalStateException("no driver in " + dir + " accepts " + url.replaceAll("[?;].*$", ""));
    Properties p = new Properties();
    if (!str(req.get("user")).isEmpty()) p.setProperty("user", str(req.get("user")));
    if (req.get("password") != null) p.setProperty("password", str(req.get("password")));
    // Oracle's cancel ("break") goes out of band by default, which NAT and containers can
    // drop; in band always arrives. Drivers that do not know the setting ignore it.
    if (url.startsWith("jdbc:oracle:")) p.setProperty("oracle.net.disableOob", "true");
    // pgjdbc: a COMMIT the server turned into a rollback is an error, not a silent success.
    if (url.startsWith("jdbc:postgresql:")) p.setProperty("raiseExceptionOnSilentRollback", "true");
    DriverManager.setLoginTimeout(15);
    conn = driver.connect(url, p);
    if (conn == null) throw new IllegalStateException("the driver refused the URL");
    conn.setAutoCommit(false);
    if (readOnly) {
      try { conn.setReadOnly(true); } catch (SQLException e) {
        try { conn.close(); } catch (SQLException e2) { /* gone */ }
        conn = null;
        throw new SQLException("this driver cannot open the connection read only (" + msg(e) + "). Use a read-only database account and turn read only off.");
      }
    }
    DatabaseMetaData md = conn.getMetaData();
    r.put("product", md.getDatabaseProductName());
    r.put("version", md.getDatabaseProductVersion());
    r.put("driver", md.getDriverName() + " " + md.getDriverVersion());
  }

  // Oracle / Tibero: EXPLAIN PLAN fills PLAN_TABLE, which a read-only transaction refuses.
  // So read-only is lifted for it (a read-only connection never has a transaction open),
  // and everything is undone after: back to a savepoint inside a transaction, else rollback.
  // The statement itself is never run.
  static void explain(Map<String, Object> req, Map<String, Object> r) throws SQLException {
    String sql = str(req.get("sql"));
    String id = str(req.get("statementId"));
    if (!id.matches("POCKET[0-9A-F]{12}")) throw new IllegalArgumentException("bad statement id");
    boolean inTx = Boolean.TRUE.equals(req.get("inTx"));
    int maxLines = (int) num(req.get("maxLines"), 2000);
    int timeout = (int) num(req.get("timeoutSec"), 30);
    boolean wasRo = false;
    try { wasRo = conn.isReadOnly(); } catch (SQLException e) { /* unknown: leave it */ }
    Savepoint sp = null;
    Statement st = null; PreparedStatement ps = null;
    try {
      if (wasRo) { conn.rollback(); conn.setReadOnly(false); }
      if (inTx) sp = conn.setSavepoint();
      st = conn.createStatement();
      running = st;
      st.setQueryTimeout(timeout);
      st.execute("EXPLAIN PLAN SET STATEMENT_ID = '" + id + "' FOR " + sql);
      ps = conn.prepareStatement("SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY('PLAN_TABLE', ?, 'TYPICAL'))");
      running = ps;
      ps.setQueryTimeout(timeout);
      ps.setString(1, id);
      List<Object> lines = new ArrayList<>();
      try (ResultSet rs = ps.executeQuery()) { while (rs.next() && lines.size() < maxLines) { String s = rs.getString(1); lines.add(s == null ? "" : s); } }
      r.put("lines", lines);
    } finally {
      running = null;
      if (ps != null) try { ps.close(); } catch (SQLException e) { /* gone */ }
      if (st != null) try { st.close(); } catch (SQLException e) { /* gone */ }
      boolean bad = false;
      if (sp != null) { try { conn.rollback(sp); } catch (SQLException e) { bad = true; } }
      else { try { conn.rollback(); } catch (SQLException e) { bad = true; } }
      if (wasRo) try { conn.setReadOnly(true); } catch (SQLException e) { bad = true; }
      // PLAN_TABLE rows not undone, or read only not back: end the helper, so the server rolls
      // the session back and the bridge reports the transaction lost and connects again.
      if (bad) Runtime.getRuntime().halt(3);
    }
  }

  static void query(Map<String, Object> req, Map<String, Object> r) throws SQLException {
    String sql = str(req.get("sql"));
    int max = (int) num(req.get("maxRows"), 500);
    int timeout = (int) num(req.get("timeoutSec"), 30);
    boolean rollback = readOnly || Boolean.TRUE.equals(req.get("rollback"));
    // A read on a writable connection: read only for it, so the database refuses a write
    // (and the bridge can ask first) instead of the write being undone quietly.
    boolean ro = rollback && !readOnly;
    Statement st = null;
    try {
      if (ro) {
        // Some drivers leave a transaction open after metadata calls: end it, then again.
        try { conn.setReadOnly(true); } catch (SQLException e) {
          conn.rollback();
          try { conn.setReadOnly(true); } catch (SQLException e2) { ro = false; throw new SQLException("cannot run this read read-only (" + msg(e2) + ")"); }
        }
      }
      // Oracle has no read-only session: a read-only transaction around each read.
      // Tibero has the same statement; a version without it still has setReadOnly.
      if (rollback && (oracle || tibero)) {
        try (Statement s = conn.createStatement()) { s.execute("SET TRANSACTION READ ONLY"); }
        catch (SQLException e) { if (!tibero) throw e; }
      }
      st = conn.createStatement();
      running = st;
      st.setQueryTimeout(timeout);
      st.setMaxRows(max + 1);
      st.setFetchSize(Math.min(max + 1, 200));
      boolean isRs = st.execute(sql);
      if (isRs) {
        ResultSet rs = st.getResultSet();
        ResultSetMetaData m = rs.getMetaData();
        int n = m.getColumnCount();
        List<Object> cols = new ArrayList<>();
        for (int i = 1; i <= n; i++) {
          Map<String, Object> c = new LinkedHashMap<>();
          c.put("name", m.getColumnLabel(i)); c.put("type", m.getColumnTypeName(i));
          cols.add(c);
        }
        List<Object> rows = new ArrayList<>();
        boolean more = false;
        while (rs.next()) {
          if (rows.size() >= max) { more = true; break; }
          List<Object> row = new ArrayList<>(n);
          for (int i = 1; i <= n; i++) row.add(cell(rs, i, m.getColumnType(i)));
          rows.add(row);
        }
        rs.close();
        r.put("columns", cols); r.put("rows", rows); r.put("more", more);
      } else {
        r.put("updateCount", st.getUpdateCount());
      }
      // Some drivers run several statements from one string (pgjdbc, others with an
      // option). The bridge sends one; more results mean it was read wrongly.
      boolean more;
      try { more = st.getMoreResults() || st.getUpdateCount() != -1; } catch (SQLFeatureNotSupportedException | AbstractMethodError e) { more = false; }
      if (more) throw new SQLException("more than one statement ran; refused (and rolled back where possible)");
    } finally {
      running = null;
      if (st != null) try { st.close(); } catch (SQLException e) { /* gone */ }
      if (rollback) try { conn.rollback(); } catch (SQLException e) { /* gone */ }
      if (ro) try { conn.setReadOnly(false); } catch (SQLException e) { /* gone */ }
    }
  }

  static Object cell(ResultSet rs, int i, int type) throws SQLException {
    switch (type) {
      case Types.DATE: case Types.TIMESTAMP: case Types.TIME: case Types.TIMESTAMP_WITH_TIMEZONE: case -101: case -102: {
        Object o = type == Types.TIME ? rs.getTime(i) : rs.getTimestamp(i);
        return o == null ? null : o.toString();
      }
      case Types.BLOB: case Types.BINARY: case Types.VARBINARY: case Types.LONGVARBINARY: {
        Object o = rs.getObject(i);
        if (o == null) return null;
        long len = o instanceof Blob ? ((Blob) o).length() : o instanceof byte[] ? ((byte[]) o).length : -1;
        Map<String, Object> b = new LinkedHashMap<>(); b.put("blob", len); return b;
      }
      case Types.CLOB: case Types.NCLOB: {
        Clob c = rs.getClob(i);
        if (c == null) return null;
        long len = c.length();
        String s = c.getSubString(1, (int) Math.min(len, CELL_MAX));
        return len > CELL_MAX ? s + "…" : s;
      }
      default: {
        Object o = rs.getObject(i);
        if (o == null) return null;
        if (o instanceof Boolean) return o;
        if (o instanceof Integer || o instanceof Short || o instanceof Byte) return ((Number) o).longValue();
        if (o instanceof Long) { long v = (Long) o; return Math.abs(v) < (1L << 53) ? (Object) v : String.valueOf(v); }
        if (o instanceof BigDecimal) return ((BigDecimal) o).toPlainString();
        if (o instanceof Double || o instanceof Float) { double d = ((Number) o).doubleValue(); return Double.isFinite(d) ? (Object) d : String.valueOf(d); }
        String s = o instanceof Number ? rs.getString(i) : String.valueOf(o);
        if (s == null) s = String.valueOf(o);
        return s.length() > CELL_MAX ? s.substring(0, CELL_MAX) + "…" : s;
      }
    }
  }

  static void tables(Map<String, Object> r) throws SQLException {
    DatabaseMetaData md = conn.getMetaData();
    String schema = oracle ? md.getUserName() : null;
    List<Object> out = new ArrayList<>();
    try (ResultSet rs = md.getTables(null, schema, "%", new String[] { "TABLE", "VIEW" })) {
      while (rs.next() && out.size() < 5000) {
        Map<String, Object> t = new LinkedHashMap<>();
        t.put("schema", rs.getString("TABLE_SCHEM")); t.put("name", rs.getString("TABLE_NAME")); t.put("type", rs.getString("TABLE_TYPE"));
        out.add(t);
      }
    }
    r.put("tables", out);
  }

  static void columns(String table, Map<String, Object> r) throws SQLException {
    DatabaseMetaData md = conn.getMetaData();
    String schema = oracle ? md.getUserName() : null;
    List<Object> out = new ArrayList<>();
    try (ResultSet rs = md.getColumns(null, schema, table, "%")) {
      while (rs.next()) {
        Map<String, Object> c = new LinkedHashMap<>();
        c.put("name", rs.getString("COLUMN_NAME")); c.put("type", rs.getString("TYPE_NAME"));
        c.put("size", rs.getInt("COLUMN_SIZE")); c.put("nullable", rs.getInt("NULLABLE") != DatabaseMetaData.columnNoNulls);
        c.put("default", rs.getString("COLUMN_DEF"));
        out.add(c);
      }
    }
    r.put("columns", out);
  }

  // approximate=true: with false, Oracle's driver runs ANALYZE TABLE (a write).
  static void indexes(String table, Map<String, Object> r) throws SQLException {
    if (oracle || tibero) { dictIndexes(table, r); return; }
    DatabaseMetaData md = conn.getMetaData();
    String schema = oracle ? md.getUserName() : null;
    String pkName = null;
    try (ResultSet rs = md.getPrimaryKeys(null, schema, table)) { while (rs.next()) pkName = rs.getString("PK_NAME"); } catch (SQLException e) { /* not offered */ }
    Map<String, Map<String, Object>> byName = new LinkedHashMap<>();
    try (ResultSet rs = md.getIndexInfo(null, schema, table, false, true)) {
      while (rs.next() && byName.size() < 500) {
        if (rs.getShort("TYPE") == DatabaseMetaData.tableIndexStatistic) continue;
        String name = rs.getString("INDEX_NAME");
        if (name == null) continue;
        Map<String, Object> x = byName.get(name);
        if (x == null) {
          x = new LinkedHashMap<>();
          x.put("name", name); x.put("unique", !rs.getBoolean("NON_UNIQUE")); x.put("primary", name.equals(pkName)); x.put("cols", new ArrayList<String>());
          byName.put(name, x);
        }
        String col = rs.getString("COLUMN_NAME");
        @SuppressWarnings("unchecked") List<String> cols = (List<String>) x.get("cols");
        cols.add(col == null ? "(식)" : col);
      }
    }
    List<Object> out = new ArrayList<>();
    for (Map<String, Object> x : byName.values()) {
      @SuppressWarnings("unchecked") List<String> cols = (List<String>) x.remove("cols");
      StringBuilder b = new StringBuilder("(");
      for (int i = 0; i < cols.size(); i++) { if (i > 0) b.append(", "); b.append(cols.get(i)); }
      x.put("columns", b.append(')').toString());
      out.add(x);
    }
    r.put("indexes", out);
  }

  // Oracle, Tibero: the user's own dictionary views (getIndexInfo of old drivers may ANALYZE).
  static void dictIndexes(String table, Map<String, Object> r) throws SQLException {
    String q = "SELECT i.index_name, i.uniqueness, c.column_name, "
      + "(SELECT COUNT(*) FROM user_constraints k WHERE k.constraint_type = 'P' AND k.index_name = i.index_name AND k.table_name = i.table_name) "
      + "FROM user_indexes i JOIN user_ind_columns c ON c.index_name = i.index_name WHERE i.table_name = ? ORDER BY i.index_name, c.column_position";
    Map<String, Map<String, Object>> byName = new LinkedHashMap<>();
    Map<String, StringBuilder> cols = new HashMap<>();
    try (PreparedStatement ps = conn.prepareStatement(q)) {
      ps.setString(1, table);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next() && byName.size() < 500) {
          String name = rs.getString(1);
          if (!byName.containsKey(name)) {
            Map<String, Object> x = new LinkedHashMap<>();
            x.put("name", name); x.put("unique", "UNIQUE".equals(rs.getString(2))); x.put("primary", rs.getInt(4) > 0);
            byName.put(name, x); cols.put(name, new StringBuilder());
          }
          StringBuilder b = cols.get(name);
          if (b.length() > 0) b.append(", ");
          b.append(rs.getString(3));
        }
      }
    }
    List<Object> out = new ArrayList<>();
    for (Map.Entry<String, Map<String, Object>> e : byName.entrySet()) { e.getValue().put("columns", "(" + cols.get(e.getKey()) + ")"); out.add(e.getValue()); }
    r.put("indexes", out);
  }

  // ---- small helpers

  static String msg(Throwable e) { String m = e.getMessage(); return (m == null ? e.getClass().getSimpleName() : m).trim(); }
  static Map<String, Object> err(Object id, String m) { Map<String, Object> r = new LinkedHashMap<>(); r.put("id", id); r.put("ok", false); r.put("error", m); return r; }
  static String str(Object o) { return o == null ? "" : String.valueOf(o); }
  static double num(Object o, double d) { return o instanceof Number ? ((Number) o).doubleValue() : d; }
  @SuppressWarnings("unchecked") static Map<String, Object> asMap(Object o) { if (!(o instanceof Map)) throw new IllegalArgumentException("not an object"); return (Map<String, Object>) o; }

  static synchronized void send(Map<String, Object> m) { StringBuilder b = new StringBuilder(); write(b, m); OUT.print(b.append('\n')); OUT.flush(); }

  static void write(StringBuilder b, Object o) {
    if (o == null) b.append("null");
    else if (o instanceof String) quote(b, (String) o);
    else if (o instanceof Boolean || o instanceof Long || o instanceof Integer) b.append(o);
    else if (o instanceof Double) b.append(o);
    else if (o instanceof Map) {
      b.append('{'); boolean first = true;
      for (Map.Entry<?, ?> e : ((Map<?, ?>) o).entrySet()) { if (!first) b.append(','); first = false; quote(b, String.valueOf(e.getKey())); b.append(':'); write(b, e.getValue()); }
      b.append('}');
    } else if (o instanceof List) {
      b.append('['); boolean first = true;
      for (Object x : (List<?>) o) { if (!first) b.append(','); first = false; write(b, x); }
      b.append(']');
    } else quote(b, String.valueOf(o));
  }

  static void quote(StringBuilder b, String s) {
    b.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"': b.append("\\\""); break;
        case '\\': b.append("\\\\"); break;
        case '\n': b.append("\\n"); break;
        case '\r': b.append("\\r"); break;
        case '\t': b.append("\\t"); break;
        default: if (c < 0x20 || c == 0x2028 || c == 0x2029) b.append(String.format("\\u%04x", (int) c)); else b.append(c);
      }
    }
    b.append('"');
  }

  // A small JSON reader: objects, arrays, strings, numbers, true/false/null.
  static final class Json {
    final String s; int i;
    Json(String s) { this.s = s; }
    Object value() {
      ws();
      if (i >= s.length()) throw new IllegalArgumentException("end of input");
      char c = s.charAt(i);
      if (c == '{') { i++; Map<String, Object> m = new LinkedHashMap<>(); ws(); if (peek('}')) { i++; return m; }
        while (true) { ws(); String k = string(); ws(); expect(':'); m.put(k, value()); ws(); if (peek(',')) { i++; continue; } expect('}'); return m; } }
      if (c == '[') { i++; List<Object> l = new ArrayList<>(); ws(); if (peek(']')) { i++; return l; }
        while (true) { l.add(value()); ws(); if (peek(',')) { i++; continue; } expect(']'); return l; } }
      if (c == '"') return string();
      if (s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
      if (s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
      if (s.startsWith("null", i)) { i += 4; return null; }
      int st = i;
      while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
      if (st == i) throw new IllegalArgumentException("unexpected " + c);
      String t = s.substring(st, i);
      if (t.matches("-?\\d{1,15}")) return Long.parseLong(t);
      return Double.parseDouble(t);
    }
    String string() {
      expect('"');
      StringBuilder b = new StringBuilder();
      while (true) {
        if (i >= s.length()) throw new IllegalArgumentException("unterminated string");
        char c = s.charAt(i++);
        if (c == '"') return b.toString();
        if (c != '\\') { b.append(c); continue; }
        char e = s.charAt(i++);
        switch (e) {
          case 'n': b.append('\n'); break; case 't': b.append('\t'); break; case 'r': b.append('\r'); break;
          case 'b': b.append('\b'); break; case 'f': b.append('\f'); break;
          case 'u': b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; break;
          default: b.append(e);
        }
      }
    }
    void ws() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
    boolean peek(char c) { return i < s.length() && s.charAt(i) == c; }
    void expect(char c) { if (!peek(c)) throw new IllegalArgumentException("expected " + c + " at " + i); i++; }
  }
}
`;

module.exports.JAVA = JAVA;
module.exports.HASH = crypto.createHash('sha256').update(JAVA).digest('hex').slice(0, 12);
