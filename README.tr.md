<p align="right">
<a href="https://www.npmjs.com/package/ytsave"><img src="https://nodei.co/npm/ytsave.svg?data=d" alt="npm üzerinde ytsave"></a>
</p>

# ytsave

[English](./README.md) · **Türkçe**

YouTube video, çalma listesi ve ses dosyalarını (`MP4`, `MP3`, `M4A` ve daha fazlası) doğrudan terminalden veya Node.js uygulamanızdan indirin. **macOS**, **Windows** ve **Linux** üzerinde ek kurulum gerektirmeden doğrudan çalışır.

![macOS Terminal üzerinde ytsave indirme ekranı](./docs/cli-downloading.png)
![macOS Terminal üzerinde ytsave duraklatılmış indirme ekranı](./docs/cli-paused.png)

## Kurulum

**Node.js 18** veya üzeri gerekir.

```bash
npm install -g ytsave
```

## Hızlı Başlangıç

**Etkileşimli mod (en kolayı):** Argüman vermeden `ytsave` çalıştırın; bağlantıyı yapıştırıp format, kalite ve kayıt klasörünü adım adım seçin.

```bash
ytsave
```

**Tek komutla indirme:** Video veya çalma listesi bağlantısını doğrudan verin.

```bash
ytsave "https://youtu.be/YE7VzlLtp-4"
```

---

## Kullanım Örnekleri

**Belirli kalitede MP4 video indirme (`1080p`, `4k`, `720p`, `best`):**

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" -q 1080p -o ./videolar
```

**MP3 veya M4A ses olarak indirme:**

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" -f mp3 -o ./muzik
ytsave "https://youtu.be/YE7VzlLtp-4" -f m4a -o ./muzik
```

**Çalma listesi indirme (tamamı veya seçili aralık):**

```bash
ytsave "https://www.youtube.com/playlist?list=PLAYLIST_ID" -o ./videolar
ytsave "https://www.youtube.com/playlist?list=PLAYLIST_ID" --playlist-items 1-5 -f mp3 -o ./muzik
```

**Altyazı, medya etiketi ve kapak görseli ekleme:**

```bash
ytsave "https://youtu.be/YE7VzlLtp-4" --subtitles tr,en --embed-metadata --embed-thumbnail
```

---

## MP4 oynatma

ytsave aynı çözünürlükte H.264 görüntüyü ve AAC sesi tercih eder. Özellikle 1440p ve 4K çözünürlüklerde kaynak yalnızca VP9 veya AV1 sunabilir. Bu durumda ytsave çözünürlüğü korur. QuickTime'da süre ilerlediği hâlde görüntü yoksa mevcut dosyayı VLC ile açmayı deneyin. H.264 için farklı bir çıktı klasöründe `-q 1080p` seçeneğini de deneyebilirsiniz.

## Duraklatma, Başlatma ve Kaldığı Yerden Devam Etme

Terminalde indirme devam ederken:

- **`Space`** — İndirmeyi duraklatır. Tekrar **`Space`** tuşuna bastığınızda kaldığı yerden devam eder.
- **`Ctrl+C`** (macOS'te **`Control+C`**) — İndirmeyi iptal eder.

**24 saat içinde kaldığınız yerden devam edin.** İndirmeyi iptal ederseniz veya terminali kapatırsanız aynı videoyu aynı format, kalite ve çıktı klasörüyle tekrar indirin. Aynı akış hâlâ mevcutsa ytsave kaldığı yerden devam eder. 24 saat dolduğunda indirme sıfırdan başlar.

### İndirme önbelleği

**Zamanlanmış temizlik varsayılan olarak kapalıdır.** Terminalden veya Node.js API’siyle yeni bir indirme başlattığınızda ytsave süresi dolmuş yarım dosyaları ve ilgili üst verileri siler. Yeni indirme başlatmazsanız bu dosyalar `--now` komutunu çalıştırana veya zamanlanmış temizliği açana kadar diskte kalır. Devam eden, duraklatılmış ve tamamlanmış indirmeler korunur.

| Komut | İşlevi |
| --- | --- |
| `ytsave cleanup --status` | Geçerli önbellek için kayıtlı ayarı gösterir. |
| `ytsave cleanup --now` | Ayarı değiştirmeden en az 24 saattir işlem görmeyen yarım indirmeleri temizler. |
| `ytsave cleanup --enable` | Tercihinizi kaydeder. Bekleyen ve gelecekteki indirmeler için temizliği zamanlar. |
| `ytsave cleanup --disable` | Zamanlamayı kapatır, görevi ve yardımcı betiği kaldırır. Yarım dosyaları korur. |

Özelliği açtığınızda geçici bir kullanıcı görevi önbelleği **saatte bir** kontrol eder. Son işlemden 24 saat sonra kaldığınız yerden devam etme süresi dolar. Görev, süresi dolan yarım dosyaları ve ilgili üst verileri bir sonraki kontrolde, genellikle son işlemden 24–25 saat sonra siler.

Görev macOS’ta launchd, Windows’ta Görev Zamanlayıcı, Linux’ta systemd kullanıcı zamanlayıcısıyla çalışır. Bekleyen indirme kalmadığında görev kendini kaldırır. Tercihiniz sonraki indirmeler için saklanır. Node.js erişilebilir olmalıdır. Bilgisayarın uykuya geçmesi, kapanması veya oturumu kapatmanız temizliği geciktirebilir. Geçerli oturumda yeni görev oluşturulmasını engellemek için `YTSAVE_AUTO_CLEANUP=0` ayarını kullanabilirsiniz.

**3.4.1’den mi geçiyorsunuz?** Zamanlanmış temizliği açtıysanız bir sonraki indirmede kontrol aralığı bir saate çıkar. Değişikliği hemen uygulamak için `ytsave cleanup --enable` komutunu çalıştırın. 3.4.0’dan kalan bir görevi kaldırmak için `ytsave cleanup --disable` komutunu kullanın.

---

## Komut Satırı Seçenekleri

| Seçenek | Açıklama | Varsayılan |
| --- | --- | --- |
| `-f, --format <fmt>` | Çıktı formatı (`mp4`, `webm`, `mkv`, `mp3`, `m4a`, `wav`, `flac`, `opus`) | `mp4` |
| `-q, --quality <q>` | Kalite (`best`, `4k` / `2160p`, `1440p`, `1080p`, `720p`, `480p`, `360p`, `320k`, `worst`) | `best` |
| `-o, --output <dir>` | Dosyaların kaydedileceği klasör | `.` |
| `--playlist` | Bağlantıda `list=` varsa tüm çalma listesini indir | `false` |
| `--no-playlist` | Yalnızca tek videoyu indir | — |
| `--playlist-items <aralık>` | Belirli videoları seç (örn. `1-5` veya `1,3,7`) | — |
| `--subtitles [diller]` | Altyazıları indir (örn. `tr,en`) | `en.*,tr.*` |
| `--embed-metadata` | Başlık/sanatçı bilgilerini dosyaya göm | `false` |
| `--embed-thumbnail` | Video küçük resmini kapak görseli olarak göm | `false` |
| `--cookies-from-browser <ad>` | Tarayıcı oturumunu kullan (`chrome`, `firefox`, `safari`, `edge`, `brave`) | — |
| `--cookies <dosya>` | Netscape formatında `cookies.txt` dosya yolu | — |
| `--proxy <url>` | HTTP/HTTPS/SOCKS proxy adresi | — |
| `--quiet` | İlerleme çıktısını gizle | `false` |
| `--verbose` | Ham `yt-dlp` çıktısını göster | `false` |
| `-v, --version` | Kurulu sürümü göster | — |
| `-h, --help` | Yardım ekranını göster | — |

### Yardımcı Komutlar

```bash
ytsave info "https://youtu.be/YE7VzlLtp-4"   # Başlık, süre ve mevcut çözünürlükleri görüntüle
ytsave update                                # İndirme araçlarını güncelle
ytsave doctor                                # Sistem ve araç durumunu kontrol et
```

`ytsave` paketini güncellemek için: `npm install -g ytsave@latest`

---

## Sorun Giderme

### 1. `Sign in to confirm you’re not a bot` hatası

YouTube; VPN / Cloudflare WARP açıkken, ortak ağlarda veya aynı IP'den peş peşe yoğun indirme yapıldığında geçici olarak oturum doğrulaması isteyebilir:

- **VPN veya Cloudflare WARP açıksa kapatın:** Çoğu durumda ek hiçbir parametreye gerek kalmadan indirme doğrudan çalışır.
- **Tarayıcı oturumunuzu kullanın:**
  ```bash
  ytsave "https://youtu.be/YE7VzlLtp-4" -q 1080p --cookies-from-browser chrome
  ```
  *(Tarayıcınıza göre `chrome`, `safari`, `firefox`, `brave` veya `edge` yazabilirsiniz. Kalıcı tanımlamak için `export YTSAVE_COOKIES_FROM_BROWSER=chrome` ortam değişkenini kullanabilirsiniz.)*

### 2. Tarayıcı çerezi okuma izinleri (macOS ve Windows)

`--cookies-from-browser` kullanırken işletim sistemi kaynaklı bir hata alırsanız:

- **macOS (`could not find ... cookies database`):** macOS gizlilik koruması Terminal'in tarayıcı verilerini okumasını engeller. **Sistem Ayarları → Gizlilik ve Güvenlik → Tam Disk Erişimi (Full Disk Access)** menüsünden kullandığınız terminal uygulamasını aktif edip terminali yeniden başlatın.
- **Windows (`Permission denied` / `Failed to decrypt with DPAPI`):** Windows'ta Chrome ve Edge açıkken çerez veritabanını kilitler ve App-Bound Encryption kullanır. `--cookies-from-browser firefox` tercih edin veya Chrome/Edge'i tamamen kapatıp tekrar deneyin.
- **Alternatif (her iki sistemde izin gerektirmeden):** Tarayıcınızdan `cookies.txt` (Netscape formatı) dışa aktarıp `--cookies cookies.txt` parametresiyle çalıştırın.

---

## Node.js ve TypeScript API

`ytsave`'i kendi JavaScript veya TypeScript projelerinizde kütüphane olarak kullanabilirsiniz (TypeScript tip tanımları dahildir):

```bash
npm install ytsave
```

```js
import {
  downloadVideo,
  downloadPlaylist,
  getVideoInfo,
  PauseController,
} from "ytsave";

// İlerleme takibi, duraklatma/devam ettirme ve iptal desteğiyle video indirme
const pauseController = new PauseController();
const abortController = new AbortController();

const video = await downloadVideo("https://youtu.be/YE7VzlLtp-4", {
  format: "mp4",
  quality: "1080p",
  output: "./videolar",
  pauseController,
  signal: abortController.signal,
  onProgress: ({ phase, percent }) => {
    if (phase === "downloading" && percent !== null) {
      console.log(`%${percent.toFixed(1)}`);
    }
  },
});

console.log("Kaydedildi:", video.filePath);

// Çalma listesini MP3 olarak indirme
const playlist = await downloadPlaylist("https://www.youtube.com/playlist?list=PLAYLIST_ID", {
  format: "mp3",
  output: "./muzik",
});

// İndirmeden video veya çalma listesi bilgilerini alma
const info = await getVideoInfo("https://youtu.be/YE7VzlLtp-4");
console.log(info.title, info.availableResolutions);
```

---

## Yasal Uyarı

Yalnızca kişisel ve eğitim amaçlı kullanım içindir. Lütfen telif hakkı yasalarına ve ilgili platformların kullanım koşullarına uyun.

## Lisans

[Apache-2.0](./LICENSE)
