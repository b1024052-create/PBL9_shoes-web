// あしおとバイオーム：靴のプログラム（XIAO ESP32C3）
//
// soundShoe_forC3.ino をもとに、次を足したもの。
//  - 靴が Wi-Fi を出し、Webアプリ（webapp.h に埋め込み）を配信する
//  - アプリと WebSocket（/ws）でやりとりする（約束ごとは js/link.js の先頭に書いてある）
//  - マス → 曲番号 の対応表を受け取り、LittleFS に保存する
//  - カードに書かれたマスの位置で音を選ぶ
//
// 2026-10-21：funshoes_step.ino（エンジニア版）の踏み検知を取り込んだ。
//  音が鳴る条件 = 「カードの上にいる（最近カードを読めた）」AND「踏んだ瞬間（感圧センサ）」
//  感圧センサを使わない旧方式（カードを読んだ瞬間に鳴らす）には USE_SENSOR = false で戻せる。
//
// 2026-11-13：2足構成に対応。
//  親の靴（IS_HUB = true）  : 今まで通り Wi-Fi を出して Webアプリを配信する。子の靴の踏みもアプリへ中継する。
//  子の靴（IS_HUB = false） : Wi-Fi は出さず、親の靴のWi-Fiにつなぐ。対応表は親から自動で受け取って保存し、
//                              踏んだ情報は親に送る（音は各靴が自分で鳴らす）。
//  スマホがつなぐのは親の靴だけ。アプリ側（webapp.h）の変更は不要。
//  書き込むとき、親と子で IS_HUB と SHOE_SIDE を変える。
//
// カードの準備：カードには、そのカードがあるマスの位置を NDEF テキストで書いておく。
//  左下を [0,0] とし、右へ x が、上へ y が増える。例）左下 [0,0]、右隣 [1,0]、真上 [0,1]
//  スマホの NFC Tools などで「テキスト」として書き込む。全角で書いても読める。
//
// 配線:
//   PN532    : I2C   SDA=D4(GPIO6)  SCL=D5(GPIO7)  VCC=3V3
//   DFPlayer : UART1 RX=D7(GPIO20)  TX=D6(GPIO21, 1kΩ経由)  VCC=5V
//   感圧センサ: 3V3 -[10kΩ]-+- D1(GPIO3)
//                          +-[DF9-16@20kg]- GND
//
// 必要なライブラリ（Arduino IDE のライブラリマネージャで入れる）
//  - Adafruit PN532
//  - DFRobotDFPlayerMini
//  - ESP Async WebServer（ESP32Async）と Async TCP（ESP32Async）
//  - ArduinoJson（v7）
//
// Webアプリを書き換えたら、書き込む前に python tools/make_webapp.py を実行する。

#include <Wire.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <LittleFS.h>
#include <HardwareSerial.h>
#include <Adafruit_PN532.h>
#include <DFRobotDFPlayerMini.h>
#include <AsyncTCP.h>
#include <ESPAsyncWebServer.h>
#include <ArduinoJson.h>
#include <esp_system.h>
#include <map>
#include <deque>
#include <vector>
#include "webapp.h"

// --- 変えてよい設定 ---
const char *AP_PASSWORD = "biome1234";      // 靴のWi-Fiのパスワード（8文字以上）

// ################################################################
// ##                                                            ##
// ##   ★★★  書き込む靴に合わせて、下の A / B のどちらかだけ   ★★★  ##
// ##   ★★★  有効にする（使わない方は行頭に // を付ける）     ★★★  ##
// ##                                                            ##
// ################################################################

// ======== A：右足（親機）＝ アプリとつながる靴。先に起動する ========
const bool IS_HUB = true;
const char *SHOE_SIDE = "R";

// ======== B：左足（子機）＝ 親機のWi-Fiにつながる靴 ========
// const bool IS_HUB = false;
// const char *SHOE_SIDE = "L";

// ################################################################
// ##  ↑ ここまで。書き込み後、シリアルモニタの最初に               ##
// ##    【親の靴 R】/【子の靴 L】と出るか必ず確認すること          ##
// ################################################################

const char *HUB_SSID = "";                  // 子の靴用。空なら "ashioto-" で始まる一番強いWi-Fiを自動で探す
const char *HUB_IP = "192.168.4.1";         // 親の靴のIPアドレス（通常は変えない）

// 鳴らし方
const bool USE_SENSOR = true;               // true: カードの上で踏んだら鳴らす / false: カードを読んだ瞬間に鳴らす（旧方式）
const unsigned long ZONE_HOLD_MS = 1500;    // 最後にカードを読めてから、これだけの間は「カードの上」とみなす
const unsigned long MIN_STEP_INTERVAL = 300;// 音の最短間隔(ms)
const unsigned long RETRIGGER_MS = 400;     // 旧方式のみ：同じカードでも、これだけ離れてから踏み直したら鳴らす
const uint16_t NFC_TIMEOUT_MS = 30;         // カード読み取りの待ち時間(ms)。長いと踏み検知とアプリの処理が遅れる

// DF9-16@20kg 踏み検知（無負荷の基準値に対する割合。踏むと値が下がる回路）
const float PRESS_RATIO = 0.995;            // 基準値から約0.5%低下で「踏んだ」候補
const float RELEASE_RATIO = 0.998;          // 基準値近くまで戻ったら「離した」候補
const int SENSOR_SAMPLES = 8;               // 1回の測定で平均する回数
const int CONFIRM_COUNT = 2;                // この回数連続で条件を満たしたら確定（ノイズ対策）

// microSD の曲の置き方
//   true : mp3 フォルダの 0001.mp3, 0002.mp3 …（番号で確実に選べる）
//   false: SD カード直下に入れた順番（funshoes_step.ino と同じ）
const bool USE_MP3_FOLDER = true;

// true : シリアルプロッタ用。文章のログを止めて、数値だけを出力する（しきい値の調整に使う）
// false: 通常動作。シリアルモニタに文章でログを出す
const bool PLOT_MODE = false;

// --- XIAO ESP32C3 ピン定義（GPIO番号で指定） ---
#define PIN_I2C_SDA  6   // D4
#define PIN_I2C_SCL  7   // D5
#define PIN_DF_RX    20  // D7  ← DFPlayerのTXへ
#define PIN_DF_TX    21  // D6  ← DFPlayerのRXへ（1kΩを挟む）
#define PIN_SENSOR   3   // D1  ← 感圧センサ（分圧の中点）
#define PIN_ADC_SEED 2   // D0  乱数シード用

#define PN532_IRQ   (-1)
#define PN532_RESET (-1)
Adafruit_PN532 nfc(PN532_IRQ, PN532_RESET, &Wire);

HardwareSerial mySerial(1);
DFRobotDFPlayerMini myDFPlayer;
bool nfcOk = false;
bool dfOk = false;
RTC_DATA_ATTR uint32_t diagnosticBootCount = 0;

AsyncWebServer server(80);
AsyncWebSocket ws("/ws");

String shoeId;

// アプリから届く対応表
struct Range { int start; int count; };
std::map<String, Range> cells;    // "x,y" → 曲番号の範囲（無いマスは無音）
int volume = 20;

// WebSocket の受信は別のタスクで動くので、届いた文字列はいったん受け箱に入れ、loop() で処理する
SemaphoreHandle_t inboxLock;
std::deque<String> inbox;
std::map<uint32_t, String> partial;  // 分割されて届く長いメッセージの組み立て用

long currentRev = -1;             // 今の対応表の版（アプリが付ける rev）。子の靴が更新の有無を見るのに使う
SemaphoreHandle_t relayLock;      // 子の靴：親へ送る踏みの待ち行列を守る
std::deque<String> relayQueue;    // 子の靴：親へ送る踏み情報
String hubSsid;                   // 子の靴：つなぐ親のWi-Fi名

// 親の靴：状態ページ（/status）に出す情報
unsigned long leafSeen = 0;       // 子の靴から最後に連絡が来た時刻（0 = まだ無い）
bool leafNfc = false, leafDf = false;
String leafSide = "";
String lastStepCell[2];           // 0 = 親、1 = 子：最後に踏んだマス
unsigned long lastStepAt[2] = {0, 0};
int lastStepTrack[2] = {0, 0};     // 最後に鳴らした曲番号（0 = 無音）
long leafRev = -1;                // 子の靴が持っている対応表の版
unsigned long leafUp = 0;         // 子の靴の稼働秒数（減ったら再起動したとみなす）
int leafBoots = 0;                // 子の靴が再起動した回数（親が起動してから）
int leafRssi = 0;                 // 子の靴から見た親の電波の強さ(dBm)
unsigned long leafHeap = 0;       // 子の靴の空きメモリ

String lastUid;                   // 最後に読めたカードの番号
String lastText;                  // そのカードに書かれていた文字
String lastCell;                  // そのカードのマス "x,y"（位置として読めなければ空）
unsigned long lastSeen = 0;       // 最後にカードを読めた時刻
unsigned long lastPlay = 0;       // 最後に音を鳴らした時刻

// 感圧センサの状態
float baseline = 4095;            // 無負荷時のセンサ値
bool pressed = false;             // 今踏んでいるか
int pressCnt = 0;
int releaseCnt = 0;
int lastRaw = 0;                  // プロッタ表示用に直近のセンサ値を保持
int pressMin = 4095;              // 踏んでいる間の最小センサ値（ログ用）
unsigned long pressStart = 0;     // 踏み始めた時刻（ログ用）

void playTrack(int track);

// 動いている間の文章ログ（プロッタモード中は出さない）
void say(const String &s) {
  if (!PLOT_MODE) Serial.println(s);
}

const char *resetReasonName(esp_reset_reason_t reason) {
  switch (reason) {
    case ESP_RST_POWERON:   return "電源投入";
    case ESP_RST_EXT:       return "外部リセット";
    case ESP_RST_SW:        return "ソフトウェアリセット";
    case ESP_RST_PANIC:     return "例外/Panic";
    case ESP_RST_INT_WDT:   return "割り込みWatchdog";
    case ESP_RST_TASK_WDT:  return "タスクWatchdog";
    case ESP_RST_WDT:       return "Watchdog";
    case ESP_RST_DEEPSLEEP: return "Deep Sleep復帰";
    case ESP_RST_BROWNOUT:  return "電源電圧低下(Brownout)";
    case ESP_RST_SDIO:      return "SDIOリセット";
    default:                return "不明/その他";
  }
}

void logBootDiagnostics() {
  esp_reset_reason_t reason = esp_reset_reason();
  if (reason == ESP_RST_POWERON || reason == ESP_RST_UNKNOWN) diagnosticBootCount = 0;
  diagnosticBootCount++;
  say("[診断] 起動回数(RTC保持): " + String(diagnosticBootCount));
  say("[診断] リセット理由: " + String(resetReasonName(reason)) + " (code=" + String((int)reason) + ")");
}

// 数秒ごとにPN532の応答を確認する。カードが無い状態と読取器の通信断を見分ける補助。
void checkNfcHealth() {
  if (PLOT_MODE) return;
  static unsigned long lastProbe = 0;
  unsigned long now = millis();
  if (now - lastProbe < 5000) return;
  lastProbe = now;

  bool wasOk = nfcOk;
  bool isOk = nfc.getFirmwareVersion() != 0;
  if (isOk && !wasOk) {
    nfc.SAMConfig();
    say("[診断] PN532の通信が復旧しました");
  } else if (!isOk && wasOk) {
    say("[診断] PN532から応答がありません。電源・GND・SDA(D4)・SCL(D5)を確認してください");
  }
  nfcOk = isOk;
}

// 2秒ごとの状態記録。PLOT_MODEでは数値出力を崩さないため停止する。
void logRuntimeDiagnostics() {
  if (PLOT_MODE) return;
  static unsigned long lastLog = 0;
  unsigned long now = millis();
  if (now - lastLog < 2000) return;
  lastLog = now;

  String cardAge = lastSeen ? String(now - lastSeen) + "ms" : String("未読");
  String line = "[診断] uptime=" + String(now / 1000) + "s NFC=" + (nfcOk ? "OK" : "NG") +
                " DFPlayer=" + (dfOk ? "OK(起動時)" : "NG") + " センサ=" + String(lastRaw) +
                " 基準=" + String(baseline, 0) + " 最終カード=" + cardAge +
                " heap=" + String(ESP.getFreeHeap());
  if (!IS_HUB) line += " WiFi=" + String(WiFi.status() == WL_CONNECTED ? "接続" : "未接続") +
                       " RSSI=" + String(WiFi.RSSI());
  say(line);
}

// 再生するファイル名の表示用（番号の先頭4桁が一致するファイルが鳴る）
String trackFileName(int track) {
  char buf[40];
  if (USE_MP3_FOLDER) snprintf(buf, sizeof(buf), "MP3/%04d*.mp3", track);
  else snprintf(buf, sizeof(buf), "SDカード直下の %d 番目のファイル", track);
  return String(buf);
}

// 踏んだ瞬間の圧力を1行にまとめる
String pressureText() {
  float th = baseline * PRESS_RATIO;
  float diff = lastRaw - baseline;
  return "圧力 " + String(lastRaw) + "（基準 " + String(baseline, 0) + " / しきい値 " + String(th, 0) +
         " / 基準との差 " + String(diff, 0) + " = " + String(diff * 100.0 / baseline, 1) + "%）";
}

// ---------------------------------------------------------------
// 対応表の反映と保存
// ---------------------------------------------------------------
void applyConfig(JsonDocument &doc) {
  cells.clear();
  for (JsonPair kv : doc["cells"].as<JsonObject>()) {
    JsonArray a = kv.value().as<JsonArray>();
    cells[String(kv.key().c_str())] = { a[0] | 1, a[1] | 1 };
  }
  volume = doc["volume"] | volume;
  currentRev = doc["rev"] | 0;
  if (dfOk) myDFPlayer.volume(volume);
  say("対応表を反映：塗られたマス " + String(cells.size()) + "、音量 " + String(volume));
}

void handleConfig(JsonDocument &doc) {
  applyConfig(doc);
  long rev = doc["rev"] | 0;

  // アプリの状態まるごとは、次につないだとき hello で返す
  File f = LittleFS.open("/app.json", "w");
  if (f) { serializeJson(doc["app"], f); f.close(); }
  doc.remove("app");
  f = LittleFS.open("/config.json", "w");
  if (f) { serializeJson(doc, f); f.close(); }

  ws.textAll(String("{\"type\":\"saved\",\"rev\":") + rev + "}");
}

void loadConfig() {
  File f = LittleFS.open("/config.json", "r");
  if (!f) { say("保存された対応表はまだありません"); return; }
  JsonDocument doc;
  if (!deserializeJson(doc, f)) applyConfig(doc);
  f.close();
}

void sendHello(uint32_t clientId) {
  String app = "null";
  File f = LittleFS.open("/app.json", "r");
  if (f) { app = f.readString(); f.close(); }
  if (app.length() == 0) app = "null";
  ws.text(clientId, String("{\"type\":\"hello\",\"shoe\":\"") + shoeId + "\",\"app\":" + app + "}");
}

// ---------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------
void pushInbox(const String &msg) {
  xSemaphoreTake(inboxLock, portMAX_DELAY);
  inbox.push_back(msg);
  xSemaphoreGive(inboxLock);
}

void onWsEvent(AsyncWebSocket *s, AsyncWebSocketClient *client, AwsEventType type, void *arg, uint8_t *data, size_t len) {
  if (type == WS_EVT_CONNECT) {
    pushInbox("@hello:" + String(client->id()));
  } else if (type == WS_EVT_DISCONNECT) {
    partial.erase(client->id());
  } else if (type == WS_EVT_DATA) {
    AwsFrameInfo *info = (AwsFrameInfo *)arg;
    String &buf = partial[client->id()];
    if (info->index == 0 && info->num == 0) buf = "";
    buf.concat((const char *)data, len);
    if (info->final && info->index + len == info->len) {
      pushInbox(buf);
      buf = "";
    }
  }
}

void processInbox() {
  std::vector<String> msgs;
  xSemaphoreTake(inboxLock, portMAX_DELAY);
  while (!inbox.empty()) { msgs.push_back(inbox.front()); inbox.pop_front(); }
  xSemaphoreGive(inboxLock);

  for (String &m : msgs) {
    if (m.startsWith("@hello:")) { sendHello(m.substring(7).toInt()); continue; }
    if (m.startsWith("@sync:")) {  // 子の靴：親の靴から対応表が届いた
      JsonDocument doc;
      if (deserializeJson(doc, m.substring(6))) { say("親から届いた対応表が読めません"); continue; }
      applyConfig(doc);
      File f = LittleFS.open("/config.json", "w");
      if (f) { serializeJson(doc, f); f.close(); }
      say("親の靴から対応表を受け取りました（rev " + String(currentRev) + "）");
      continue;
    }
    JsonDocument doc;
    if (deserializeJson(doc, m)) { say("読めないメッセージを受け取りました"); continue; }
    const char *t = doc["type"] | "";
    if (strcmp(t, "config") == 0) handleConfig(doc);
    else if (strcmp(t, "play") == 0) playTrack(doc["track"] | 1);
  }
}

// ---------------------------------------------------------------
// DFPlayer
// ---------------------------------------------------------------
void playTrack(int track) {
  if (!dfOk) {
    say("[診断] DFPlayer未初期化のため再生要求を送れません");
    return;
  }
  if (USE_MP3_FOLDER) myDFPlayer.playMp3Folder(track);  // mp3 フォルダの 0001.mp3 など
  else myDFPlayer.play(track);                          // SD カード直下に入れた順番
  say("[診断] DFPlayerへ再生要求: " + String(track) + "番");
}

bool initDFPlayer() {
  for (int attempt = 1; attempt <= 5; attempt++) {
    say("DFPlayer初期化 試行 " + String(attempt));
    delay(1500);  // DFPlayerの起動待ち
    if (myDFPlayer.begin(mySerial, false, true)) return true;
    say("  → 応答なし");
  }
  return false;
}

// DFPlayerからの通知のうち、困ったときに見たいものだけ出す
void printDetail(uint8_t type, int value) {
  switch (type) {
    case TimeOut:              say("DF: タイムアウト"); break;
    case DFPlayerCardRemoved:  say("DF: SDカード抜去"); break;
    case DFPlayerCardOnline:   say("DF: SDカード認識"); break;
    case DFPlayerCardInserted: say("DF: SDカード挿入"); break;
    case DFPlayerPlayFinished: say("  ♪ 再生終了: " + String(value) + " 番"); break;
    case DFPlayerError:
      switch (value) {
        case Busy:          say("DF エラー: SDカードが見つかりません"); break;
        case FileIndexOut:  say("DF エラー: ファイル番号が範囲外"); break;
        case FileMismatch:  say("DF エラー: ファイルが見つかりません"); break;
        default:            say("DF エラー: " + String(value)); break;
      }
      break;
    default: break;
  }
}

// ---------------------------------------------------------------
// 踏んだとき
// ---------------------------------------------------------------
String uidToString(const uint8_t *uid, uint8_t len) {
  String s;
  for (uint8_t i = 0; i < len; i++) {
    if (i) s += ':';
    if (uid[i] < 0x10) s += '0';
    s += String(uid[i], HEX);
  }
  s.toUpperCase();
  return s;
}

// NDEFテキストを読む。短いテキスト前提で page 4〜15（48バイト）だけ読む（funshoes_step.ino と同じ）
String readNdefText() {
  uint8_t buffer[48];
  int totalBytesRead = 0;
  for (uint8_t page = 4; page < 16; page++) {
    uint8_t data[4];
    if (!nfc.ntag2xx_ReadPage(page, data)) break;
    memcpy(buffer + totalBytesRead, data, 4);
    totalBytesRead += 4;
  }

  int i = 0;
  while (i < totalBytesRead && buffer[i] != 0x03) i++;  // NDEF メッセージの始まり
  if (i >= totalBytesRead) return "";
  i += 2;
  if (i >= totalBytesRead) return "";
  if (buffer[i] != 0xD1 && buffer[i] != 0xD2) return "";
  i += 2;
  uint8_t payloadLength = buffer[i];
  i += 2;
  uint8_t langCodeLength = buffer[i] & 0x3F;
  i += 1 + langCodeLength;

  int textLength = (int)payloadLength - 1 - langCodeLength;
  if (textLength <= 0 || i + textLength > totalBytesRead) return "";
  String text;
  for (int j = 0; j < textLength; j++) text += (char)buffer[i + j];
  return text;
}

// カードの文字 "[2,3]" → マス "2,3"。位置として読めなければ空
String parseCell(String t) {
  const char *wide[][2] = { {"［", "["}, {"］", "]"}, {"，", ","}, {"、", ","}, {"０", "0"}, {"１", "1"}, {"２", "2"},
                            {"３", "3"}, {"４", "4"}, {"５", "5"}, {"６", "6"}, {"７", "7"}, {"８", "8"}, {"９", "9"} };
  for (auto &w : wide) t.replace(w[0], w[1]);
  t.replace(" ", "");
  t.replace("[", "");
  t.replace("]", "");
  int comma = t.indexOf(',');
  if (comma <= 0 || comma == (int)t.length() - 1) return "";
  for (int i = 0; i < (int)t.length(); i++) {
    if (i != comma && !isDigit(t[i])) return "";
  }
  return String(t.substring(0, comma).toInt()) + "," + String(t.substring(comma + 1).toInt());
}

String urlEncode(const String &s) {
  String out;
  char buf[4];
  for (size_t i = 0; i < s.length(); i++) {
    uint8_t c = s[i];
    if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == ',') out += (char)c;
    else { snprintf(buf, sizeof(buf), "%%%02X", c); out += buf; }
  }
  return out;
}

// 踏んだことをアプリに知らせる
//  親の靴：そのままアプリへ送る / 子の靴：親へ送る待ち行列に入れる（親がアプリへ中継する）
void reportStep(const String &cell, const String &text, int track) {
  if (IS_HUB) {
    JsonDocument doc;
    doc["type"] = "step";
    if (cell.length()) {
      doc["cell"] = cell;
    } else {
      doc["cell"] = nullptr;  // 書き忘れ・書き間違いに気づけるよう、アプリにも知らせる
      doc["text"] = text;
    }
    doc["side"] = SHOE_SIDE;
    doc["track"] = track;            // 鳴らした曲番号（0 = 無音）
    doc["raw"] = lastRaw;            // 踏んだ瞬間のセンサ値
    doc["base"] = (int)baseline;     // センサの基準値
    String out;
    serializeJson(doc, out);
    ws.textAll(out);
    lastStepCell[0] = cell.length() ? cell : String("読めない");
    lastStepTrack[0] = track;
    lastStepAt[0] = millis();
  } else {
    String q = "/leaf/step?side=" + String(SHOE_SIDE) + "&cell=" + urlEncode(cell) + "&text=" + urlEncode(text) +
               "&track=" + String(track) + "&raw=" + String(lastRaw) + "&base=" + String((int)baseline);
    xSemaphoreTake(relayLock, portMAX_DELAY);
    if (relayQueue.size() < 10) relayQueue.push_back(q);
    xSemaphoreGive(relayLock);
  }
}

// 鳴らしたら 1、無音のマスなら 0、位置が読めないカードなら -1
int onStep() {
  if (lastCell.length() == 0) {
    reportStep("", lastText, 0);
    say("  座標  : 読めません（カードの中身: \"" + lastText + "\"）→ 無音");
    return -1;
  }
  auto r = cells.find(lastCell);
  if (r == cells.end()) {
    reportStep(lastCell, "", 0);
    say("  座標  : [" + lastCell + "]（アプリで塗られていないマス）→ 無音");
    return 0;
  }

  int track = r->second.start + random(0, r->second.count);
  reportStep(lastCell, "", track);
  say("  座標  : [" + lastCell + "]");
  say("  範囲  : " + String(r->second.start) + "〜" + String(r->second.start + r->second.count - 1) +
      " 番（" + String(r->second.count) + " 曲）");
  say("  再生  : " + String(track) + " 番 → " + trackFileName(track) + "  音量 " + String(volume));
  playTrack(track);
  return 1;
}

// カードを読んで lastCell / lastSeen を更新する
// 同じカード（番号が同じ）なら、時間のかかる文字の読み出しは省く
void readCard() {
  uint8_t uid[7];
  uint8_t uidLength;
  if (!nfc.readPassiveTargetID(PN532_MIFARE_ISO14443A, uid, &uidLength, NFC_TIMEOUT_MS)) return;

  String u = uidToString(uid, uidLength);
  unsigned long now = millis();
  bool sameCard = u == lastUid;
  if (!sameCard) {
    String text = readNdefText();
    if (text.length() == 0) {
      static unsigned long lastNdefWarning = 0;
      if (lastNdefWarning == 0 || now - lastNdefWarning >= 2000) {
        say("[診断] NFCカードUIDは検出しましたが、NDEFテキストを読めませんでした");
        lastNdefWarning = now;
      }
      return;  // 読めなかった（次回に再挑戦）
    }
    lastText = text;
    lastCell = parseCell(text);
    say("[カード] UID " + u + "  中身 \"" + text + "\"  → 座標 " +
        (lastCell.length() ? "[" + lastCell + "]" : String("（読めません）")));
  }
  // 旧方式：足を乗せている間は読み続けるので、離れてから踏み直したときだけ鳴らす
  bool fresh = !sameCard || (now - lastSeen > RETRIGGER_MS);
  lastUid = u;
  lastSeen = now;
  if (!USE_SENSOR && fresh) onStep();
}

// 最近カードを読めていれば「カードの上」
bool onCard() {
  return lastUid.length() > 0 && millis() - lastSeen <= ZONE_HOLD_MS;
}

// ---------------------------------------------------------------
// 感圧センサ
// ---------------------------------------------------------------
int readSensor() {
  long sum = 0;
  for (int i = 0; i < SENSOR_SAMPLES; i++) sum += analogRead(PIN_SENSOR);
  return sum / SENSOR_SAMPLES;
}

// 踏んだ瞬間（立ち上がり）だけ true を返す
bool detectStep() {
  int raw = readSensor();
  lastRaw = raw;

  if (!pressed) {
    if (raw < baseline * PRESS_RATIO) {
      if (++pressCnt >= CONFIRM_COUNT) {
        pressed = true;
        pressCnt = releaseCnt = 0;
        pressMin = raw;
        pressStart = millis();
        return true;  // ★踏んだ瞬間
      }
    } else {
      pressCnt = 0;
    }
  } else {
    if (raw < pressMin) pressMin = raw;
    if (raw > baseline * RELEASE_RATIO) {
      if (++releaseCnt >= CONFIRM_COUNT) {
        say("[離した] " + String(millis() - pressStart) + " ms 踏んでいた  最小値 " + String(pressMin) +
            "（基準との差 " + String(pressMin - (int)baseline) + "）");
        pressed = false;
        pressCnt = releaseCnt = 0;
      }
    } else {
      releaseCnt = 0;
    }
  }
  return false;
}

// 起動時に無負荷の基準値を測る（約2秒）
void calibrateSensor() {
  say("センサの基準値を測定します。踏まないでください（2秒）");
  delay(500);
  long sum = 0;
  int n = 0;
  unsigned long t0 = millis();
  while (millis() - t0 < 2000) {
    sum += readSensor();
    n++;
    delay(10);
  }
  baseline = (float)sum / n;
  say("基準値: " + String(baseline, 1) + "  踏みしきい値: " + String(baseline * PRESS_RATIO, 1));
}

// シリアルプロッタ用の出力（1行 = 1サンプル）
//   value    : センサ値
//   press_th : 踏みしきい値（これを下回ると踏み候補）
//   rel_th   : 離しきい値（これを上回ると離し候補）
//   pressed  : 踏み状態（踏んでいる間 1000）
//   area     : カードの上にいる間 600
//   play     : 再生コマンドを送った瞬間だけ 2000
//   unreg    : 位置が読めないカードで、鳴らせなかった瞬間だけ 1500
void plotOutput(bool played, bool unreg) {
  Serial.printf("value:%d,press_th:%d,rel_th:%d,pressed:%d,area:%d,play:%d,unreg:%d\n",
                lastRaw, (int)(baseline * PRESS_RATIO), (int)(baseline * RELEASE_RATIO),
                pressed ? 1000 : 0, onCard() ? 600 : 0, played ? 2000 : 0, unreg ? 1500 : 0);
}

// ---------------------------------------------------------------
// ---------------------------------------------------------------
// 状態ページ（親の靴の http://192.168.4.1/status）
// ---------------------------------------------------------------
const char STATUS_HTML[] PROGMEM = R"HTML(<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>靴の状態</title>
<style>
body{font-family:sans-serif;margin:0;padding:16px;background:#f4f4f2;color:#222}
h1{font-size:18px;margin:0 0 12px}
.card{background:#fff;border-radius:12px;padding:14px;margin-bottom:12px;box-shadow:0 1px 3px #0002}
.name{font-size:16px;font-weight:bold;display:flex;align-items:center;gap:8px}
.dot{width:14px;height:14px;border-radius:50%;background:#bbb;display:inline-block}
.ok{background:#2eae4f}.ng{background:#d9423b}
table{width:100%;border-collapse:collapse;margin-top:8px;font-size:14px}
td{padding:4px 0;border-top:1px solid #eee}td:last-child{text-align:right;font-weight:bold}
.big{font-size:22px}
.note{font-size:12px;color:#777}
</style></head><body>
<h1>靴の状態 <span class="note" id="upd"></span></h1>
<div class="card"><div class="name"><span class="dot ok" id="hd"></span><span id="hn">親の靴</span></div>
<table>
<tr><td>NFC（PN532）</td><td id="hnfc">-</td></tr>
<tr><td>音（DFPlayer）</td><td id="hdf">-</td></tr>
<tr><td>最後に踏んだマス</td><td class="big" id="hs">-</td></tr>
<tr><td>対応表</td><td id="hc">-</td></tr>
</table></div>
<div class="card"><div class="name"><span class="dot" id="ld"></span><span id="ln">子の靴</span></div>
<table>
<tr><td>接続</td><td id="lc">-</td></tr>
<tr><td>NFC（PN532）</td><td id="lnfc">-</td></tr>
<tr><td>音（DFPlayer）</td><td id="ldf">-</td></tr>
<tr><td>最後に踏んだマス</td><td class="big" id="ls">-</td></tr>
<tr><td>対応表の版</td><td id="lr">-</td></tr>
</table></div>
<p class="note">1秒ごとに自動で更新します。子の靴は、5秒以上連絡がないと「切断」と表示します。</p>
<script>
const $=id=>document.getElementById(id);
const yn=v=>v?"OK":"✕";
const ago=(c,m)=>m<0?"まだ無し":"["+c+"]（"+(m<1000?"いま":(m/1000).toFixed(0)+"秒前")+"）";
async function tick(){
  try{
    const d=await (await fetch("/leaf/state",{cache:"no-store"})).json();
    $("hn").textContent="親の靴（"+d.hub.side+"）";
    $("hnfc").textContent=yn(d.hub.nfc);$("hdf").textContent=yn(d.hub.df);
    $("hs").textContent=ago(d.hub.step,d.hub.ago);
    $("hc").textContent="塗られたマス "+d.hub.cells+" / 版 "+d.hub.rev;
    const l=d.leaf;
    $("ln").textContent="子の靴"+(l.side?"（"+l.side+"）":"");
    $("ld").className="dot "+(l.connected?"ok":"ng");
    $("lc").textContent=l.connected?"接続済み":(l.seen?"切断":"まだつながっていません");
    $("lnfc").textContent=l.seen?yn(l.nfc):"-";$("ldf").textContent=l.seen?yn(l.df):"-";
    $("ls").textContent=ago(l.step,l.ago);
    $("lr").textContent=l.connected?(l.rev===d.hub.rev?"親と同じ（"+l.rev+"）":"更新待ち"):"-";
    $("upd").textContent=new Date().toLocaleTimeString();
  }catch(e){$("upd").textContent="（親の靴につながっていません）";}
}
tick();setInterval(tick,1000);
</script></body></html>)HTML";

// ---------------------------------------------------------------
// 子の靴：親の靴との通信（別タスクで動かし、踏み検知をじゃましない）
// ---------------------------------------------------------------
bool httpGet(const String &path, String &body) {
  HTTPClient http;
  http.setConnectTimeout(1000);
  http.setTimeout(1000);
  if (!http.begin(String("http://") + HUB_IP + path)) return false;
  int code = http.GET();
  if (code == 200) body = http.getString();
  http.end();
  return code == 200;
}

void leafTask(void *) {
  unsigned long lastPoll = 0;
  bool wasConnected = false;
  for (;;) {
    if (WiFi.status() != WL_CONNECTED) {
      if (wasConnected) { say("親の靴との接続が切れました"); wasConnected = false; }
      if (hubSsid.length() == 0) {
        if (strlen(HUB_SSID) > 0) {
          hubSsid = HUB_SSID;
        } else {
          int n = WiFi.scanNetworks();
          int best = -1, bestRssi = -1000;
          for (int i = 0; i < n; i++) {
            if (WiFi.SSID(i).startsWith("ashioto-") && WiFi.RSSI(i) > bestRssi) { best = i; bestRssi = WiFi.RSSI(i); }
          }
          if (best >= 0) hubSsid = WiFi.SSID(best);
          WiFi.scanDelete();
        }
        if (hubSsid.length() == 0) {
          say("親の靴のWi-Fi（ashioto-…）が見つかりません。探し直します");
          vTaskDelay(3000 / portTICK_PERIOD_MS);
          continue;
        }
        say("親の靴を発見: " + hubSsid);
      }
      WiFi.begin(hubSsid.c_str(), AP_PASSWORD);
      for (int i = 0; i < 50 && WiFi.status() != WL_CONNECTED; i++) vTaskDelay(200 / portTICK_PERIOD_MS);
      if (WiFi.status() != WL_CONNECTED) {
        say("親の靴につながりません。やり直します");
        if (strlen(HUB_SSID) == 0) hubSsid = "";
        vTaskDelay(2000 / portTICK_PERIOD_MS);
        continue;
      }
      say("親の靴に接続しました（自分のIP " + WiFi.localIP().toString() + "）");
      wasConnected = true;
      lastPoll = 0;
    }

    // 1. たまった踏みを親へ送る
    for (;;) {
      String q;
      xSemaphoreTake(relayLock, portMAX_DELAY);
      bool empty = relayQueue.empty();
      if (!empty) { q = relayQueue.front(); relayQueue.pop_front(); }
      xSemaphoreGive(relayLock);
      if (empty) break;
      String body;
      if (!httpGet(q, body)) say("踏みを親に送れませんでした");
    }

    // 2. 2秒ごとに、対応表が新しくなっていないか見る
    if (millis() - lastPoll > 2000) {
      lastPoll = millis();
      String rev, body;
      String q = "/leaf/rev?side=" + String(SHOE_SIDE) + "&nfc=" + (nfcOk ? 1 : 0) + "&df=" + (dfOk ? 1 : 0) +
                 "&mrev=" + String(currentRev) + "&up=" + String(millis() / 1000) +
                 "&rssi=" + String(WiFi.RSSI()) + "&heap=" + String(ESP.getFreeHeap());
      if (httpGet(q, rev) && rev.toInt() != currentRev) {
        if (httpGet("/leaf/config", body)) pushInbox("@sync:" + body);
      }
    }
    vTaskDelay(100 / portTICK_PERIOD_MS);
  }
}

void setup() {
  Serial.begin(115200);
  delay(1000);
  say("=== 初期化開始 ===");
  logBootDiagnostics();
  analogReadResolution(12);
  pinMode(PIN_SENSOR, INPUT);
  randomSeed(analogRead(PIN_ADC_SEED) + micros());
  inboxLock = xSemaphoreCreateMutex();
  relayLock = xSemaphoreCreateMutex();

  if (!LittleFS.begin(true)) say("LittleFS が使えません（保存できません）");

  // PN532 や DFPlayer が見つからなくても止めない（アプリの設定はできるようにする）
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  nfc.begin();
  if (nfc.getFirmwareVersion()) {
    nfc.SAMConfig();
    nfcOk = true;
    say("PN532 OK");
  } else {
    say("PN532が見つかりません。");
  }

  mySerial.begin(9600, SERIAL_8N1, PIN_DF_RX, PIN_DF_TX);
  if (initDFPlayer()) {
    dfOk = true;
    say("DFPlayer OK");
  } else {
    say("DFPlayerが見つかりません。電源・TX/RX・SDカードを確認してください");
  }

  loadConfig();
  if (dfOk) myDFPlayer.volume(volume);

  if (USE_SENSOR) calibrateSensor();

  // 靴のWi-Fi（親：Wi-Fiを出す / 子：親のWi-Fiにつなぐ）
  WiFi.mode(IS_HUB ? WIFI_AP : WIFI_STA);
  String mac = WiFi.macAddress();
  mac.replace(":", "");
  shoeId = mac;
  if (IS_HUB) {
    String ssid = "ashioto-" + mac.substring(8);
    WiFi.softAP(ssid.c_str(), AP_PASSWORD);
    say("【親の靴 " + String(SHOE_SIDE) + "】Wi-Fi: " + ssid + "（パスワード " + String(AP_PASSWORD) + "）");
    say("アプリ: http://" + WiFi.softAPIP().toString());
    say("2足の状態確認: http://" + WiFi.softAPIP().toString() + "/status");
  } else {
    say("【子の靴 " + String(SHOE_SIDE) + "】親の靴のWi-Fiを探します");
    WiFi.setAutoReconnect(true);
    xTaskCreate(leafTask, "leaf", 16384, nullptr, 1, nullptr);   // HTTP通信は大きめのスタックが要る
  }

  // Webアプリの配信（親の靴だけ）
  if (IS_HUB) {
  for (size_t i = 0; i < WEBAPP_FILE_COUNT; i++) {
    const WebFile *fp = &WEBAPP_FILES[i];
    server.on(fp->path, HTTP_GET, [fp](AsyncWebServerRequest *req) {
      AsyncWebServerResponse *res = req->beginResponse(200, fp->mime, fp->data, fp->len);
      res->addHeader("Content-Encoding", "gzip");
      res->addHeader("Cache-Control", "no-cache");
      req->send(res);
    });
  }
  // 子の靴向けの窓口
  server.on("/leaf/rev", HTTP_GET, [](AsyncWebServerRequest *req) {
    leafSeen = millis();
    if (req->hasParam("side")) leafSide = req->getParam("side")->value();
    if (req->hasParam("nfc")) leafNfc = req->getParam("nfc")->value() == "1";
    if (req->hasParam("df")) leafDf = req->getParam("df")->value() == "1";
    if (req->hasParam("mrev")) leafRev = req->getParam("mrev")->value().toInt();
    if (req->hasParam("up")) {
      unsigned long up = req->getParam("up")->value().toInt();
      if (up + 1 < leafUp) leafBoots++;  // 稼働秒数が減った = 再起動した
      leafUp = up;
    }
    if (req->hasParam("rssi")) leafRssi = req->getParam("rssi")->value().toInt();
    if (req->hasParam("heap")) leafHeap = req->getParam("heap")->value().toInt();
    req->send(200, "text/plain", String(currentRev));
  });
  server.on("/status", HTTP_GET, [](AsyncWebServerRequest *req) {
    req->send(200, "text/html; charset=utf-8", STATUS_HTML);
  });
  server.on("/leaf/state", HTTP_GET, [](AsyncWebServerRequest *req) {
    unsigned long now = millis();
    JsonDocument doc;
    JsonObject h = doc["hub"].to<JsonObject>();
    h["side"] = SHOE_SIDE;
    h["nfc"] = nfcOk;
    h["df"] = dfOk;
    h["cells"] = (int)cells.size();
    h["rev"] = currentRev;
    h["step"] = lastStepCell[0];
    h["ago"] = lastStepAt[0] ? (long)(now - lastStepAt[0]) : -1;
    h["track"] = lastStepTrack[0];
    JsonObject l = doc["leaf"].to<JsonObject>();
    l["seen"] = leafSeen != 0;
    l["connected"] = leafSeen != 0 && now - leafSeen < 5000;
    l["side"] = leafSide;
    l["nfc"] = leafNfc;
    l["df"] = leafDf;
    l["rev"] = leafRev;
    l["step"] = lastStepCell[1];
    l["ago"] = lastStepAt[1] ? (long)(now - lastStepAt[1]) : -1;
    l["track"] = lastStepTrack[1];
    l["last"] = leafSeen ? (long)(now - leafSeen) : -1;   // 最後の連絡から何ms
    l["up"] = (long)leafUp;
    l["boots"] = leafBoots;
    l["rssi"] = leafRssi;
    l["heap"] = (long)leafHeap;
    String out;
    serializeJson(doc, out);
    AsyncWebServerResponse *res = req->beginResponse(200, "application/json", out);
    res->addHeader("Access-Control-Allow-Origin", "*");
    res->addHeader("Cache-Control", "no-store");
    req->send(res);
  });
  server.on("/leaf/config", HTTP_GET, [](AsyncWebServerRequest *req) {
    if (LittleFS.exists("/config.json")) req->send(LittleFS, "/config.json", "application/json");
    else req->send(200, "application/json", "{\"rev\":0,\"cells\":{}}");
  });
  server.on("/leaf/step", HTTP_GET, [](AsyncWebServerRequest *req) {
    String side = req->hasParam("side") ? req->getParam("side")->value() : "R";
    String cell = req->hasParam("cell") ? req->getParam("cell")->value() : "";
    String text = req->hasParam("text") ? req->getParam("text")->value() : "";
    leafSeen = millis();
    int track = req->hasParam("track") ? req->getParam("track")->value().toInt() : 0;
    lastStepCell[1] = cell.length() ? cell : String("読めない");
    lastStepTrack[1] = track;
    lastStepAt[1] = millis();
    JsonDocument doc;
    doc["type"] = "step";
    if (cell.length()) {
      doc["cell"] = cell;
    } else {
      doc["cell"] = nullptr;
      doc["text"] = text;
    }
    doc["side"] = side;
    doc["track"] = track;
    if (req->hasParam("raw")) doc["raw"] = req->getParam("raw")->value().toInt();
    if (req->hasParam("base")) doc["base"] = req->getParam("base")->value().toInt();
    String out;
    serializeJson(doc, out);
    ws.textAll(out);
    req->send(200, "text/plain", "ok");
  });
  server.onNotFound([](AsyncWebServerRequest *req) { req->redirect("/"); });
  ws.onEvent(onWsEvent);
  server.addHandler(&ws);
  server.begin();
  }

  say(USE_SENSOR ? "=== 準備完了：カードの上で踏むと音が鳴ります ==="
                 : "=== 準備完了：カードを踏むと音が鳴ります ===");
}

void loop() {
  processInbox();

  checkNfcHealth();

  if (dfOk && myDFPlayer.available()) printDetail(myDFPlayer.readType(), myDFPlayer.read());

  // 1. 今いるカードを更新
  if (nfcOk) readCard();
  else delay(20);

  // 2. 踏んだ瞬間を検出
  if (USE_SENSOR) {
    bool played = false;
    bool unreg = false;
    if (detectStep()) {
      unsigned long now = millis();
      say("------------------------------");
      say("[踏んだ] " + pressureText());
      if (!onCard()) {
        say("  → カードの上にいないため無音（最後にカードを読んでから " +
            (lastUid.length() ? String(now - lastSeen) + " ms" : String("一度も読めていません")) + "）");
      } else if (now - lastPlay < MIN_STEP_INTERVAL) {
        say("  → 前の音から " + String(now - lastPlay) + " ms しか経っていないため無視");
      } else {
        int result = onStep();
        played = result == 1;
        unreg = result == -1;
        lastPlay = now;
      }
    }
    if (PLOT_MODE) plotOutput(played, unreg);
  }

  static unsigned long lastClean = 0;
  if (millis() - lastClean > 1000) {
    if (IS_HUB) ws.cleanupClients();
    lastClean = millis();
  }

  logRuntimeDiagnostics();
}
