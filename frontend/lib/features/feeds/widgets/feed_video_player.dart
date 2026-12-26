import 'dart:math' as math;
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:video_player/video_player.dart';
import 'package:restore/core/constants/app_colors.dart';
import 'package:restore/core/constants/app_icons.dart';
import 'package:restore/core/network/media_url.dart';
import 'package:restore/l10n/app_localizations.dart';
import 'package:restore/shared/widgets/app_local_image.dart';

/// Video bài Bảng tin kiểu mạng xã hội: tải sẵn khung hình đầu (không tự phát
/// trong danh sách), nút phát tròn ở giữa; đang phát thì chạm để dừng, có thanh
/// tua, thời gian đã phát / tổng, nút tắt / bật tiếng và nút xem toàn màn hình.
///
/// [compact]: ô trong lưới nhiều ảnh / video, chỉ hiện khung hình đầu (cắt vừa
/// ô) với nút phát, chạm thì gọi [onTap] (mở trình xem toàn màn hình).
/// [autoplay]: phát ngay khi tải xong (trình xem toàn màn hình).
/// [poster]: ảnh bìa từ máy chủ; có thì hiện ảnh này và chỉ tải video khi bấm
/// phát (cuộn bảng tin không tốn dữ liệu video), không thì tải sẵn video để
/// lấy khung hình đầu.
/// [fill]: phủ kín khung cha (ô lớn trong lưới), cắt bớt mép video thay vì để
/// dải đen; mặc định giữ đúng tỉ lệ video.
/// [fullscreen]: đang ở trình xem toàn màn hình, không giới hạn chiều cao.
/// [onFullscreen]: có thì hiện nút xem toàn màn hình; nhận vị trí đang phát và
/// trạng thái tắt tiếng để xem tiếp qua [startAt], [startMuted].
class FeedVideoPlayer extends StatefulWidget {
  const FeedVideoPlayer({
    super.key,
    required this.url,
    this.poster,
    this.controllerBuilder,
    this.compact = false,
    this.autoplay = false,
    this.fill = false,
    this.onTap,
    this.fullscreen = false,
    this.onFullscreen,
    this.startAt = Duration.zero,
    this.startMuted = false,
  });
  final String url;
  final String? poster;
  final VideoPlayerController Function(Uri)? controllerBuilder;
  final bool compact, autoplay, fill, fullscreen, startMuted;
  final VoidCallback? onTap;
  final void Function(Duration position, bool muted)? onFullscreen;
  final Duration startAt;
  @override
  State<FeedVideoPlayer> createState() => _FeedVideoPlayerState();
}

/// Vị trí lấy khung hình đầu làm ảnh bìa trên web
const _posterAt = Duration(milliseconds: 50);

/// Bề ngang giải mã ảnh bìa
const _posterWidth = 900;

class _FeedVideoPlayerState extends State<FeedVideoPlayer>
    with WidgetsBindingObserver {
  VideoPlayerController? _controller;
  int _generation = 0;
  bool _loading = false, _failed = false;

  /// Người xem đã bấm phát (hoặc [FeedVideoPlayer.autoplay]): phát khi tải xong
  bool _wantPlay = false;

  /// Tỉ lệ ảnh bìa: khung đúng cỡ từ đầu, bấm phát không bị nhảy khung
  double? _posterAspect;
  ImageStream? _posterStream;
  late final _posterListener = ImageStreamListener((info, _) {
    final aspect = info.image.width / info.image.height;
    info.dispose();
    if (mounted && aspect != _posterAspect) {
      setState(() => _posterAspect = aspect);
    }
  }, onError: (_, _) {});

  void _readPosterAspect() {
    final poster = widget.poster;
    final stream = poster == null || widget.compact || widget.fill
        ? null
        : AppLocalImage.provider(
            poster,
            cacheWidth: _posterWidth,
          ).resolve(createLocalImageConfiguration(context));
    if (stream?.key == _posterStream?.key) return;
    _posterStream?.removeListener(_posterListener);
    _posterStream = stream?..addListener(_posterListener);
  }

  /// Tải sẵn video khi hiện: không có ảnh bìa (cần khung hình đầu) hoặc tự phát
  bool get _preload => widget.poster == null || widget.autoplay;

  /// Màn đang hiện và app đang mở: chỉ khi đó mới được phát
  bool get _visible {
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    return (lifecycle == null || lifecycle == AppLifecycleState.resumed) &&
        TickerMode.valuesOf(context).enabled &&
        ModalRoute.of(context)?.isCurrent != false;
  }

  Future<void> _load() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _failed = false;
    });
    final generation = ++_generation;
    await _controller?.dispose();
    if (!mounted || generation != _generation) return;
    final uri = Uri.parse(resolveMediaUrl(widget.url)!);
    final controller =
        widget.controllerBuilder?.call(uri) ??
        VideoPlayerController.networkUrl(uri);
    _controller = controller;
    try {
      await controller.initialize();
      if (!mounted || controller != _controller) return;
      if (widget.startMuted) await controller.setVolume(0);
      if (widget.startAt > Duration.zero) {
        await controller.seekTo(widget.startAt);
      }
      if (!mounted || controller != _controller) return;
      if (_wantPlay && _visible) {
        await controller.play();
      } else if (kIsWeb && widget.poster == null) {
        // Trình duyệt chỉ vẽ khung hình đầu sau khi tua: tua nhẹ để hiện ảnh
        // bìa thay vì khung đen
        await controller.seekTo(_posterAt);
      }
      _wantPlay = false;
    } catch (_) {
      if (mounted && controller == _controller) _failed = true;
    } finally {
      if (mounted && controller == _controller) {
        setState(() => _loading = false);
      }
    }
  }

  void _play() {
    final controller = _controller;
    if (controller != null && controller.value.isInitialized) {
      if (controller.value.position >= controller.value.duration) {
        controller.seekTo(Duration.zero);
      }
      controller.play();
      return;
    }
    setState(() => _wantPlay = true);
    if (_failed || controller == null) _load();
  }

  /// Dừng ở bài rồi mở trình xem, phát tiếp từ vị trí đang xem
  void _openFullscreen() {
    final value = _controller?.value;
    _controller?.pause();
    setState(() => _wantPlay = false);
    widget.onFullscreen!(
      value == null || value.position >= value.duration
          ? Duration.zero
          : value.position,
      value?.volume == 0,
    );
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _wantPlay = widget.autoplay;
    // Tải khung hình đầu sau khung vẽ đầu tiên (đã có context để xét hiện / ẩn)
    if (_preload) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _load();
      });
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _readPosterAspect();
    if (!TickerMode.valuesOf(context).enabled) _controller?.pause();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) _controller?.pause();
  }

  @override
  void didUpdateWidget(FeedVideoPlayer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.poster != widget.poster) {
      _posterAspect = null;
      _readPosterAspect();
    }
    if (oldWidget.url != widget.url) {
      _generation++;
      _controller?.dispose();
      _controller = null;
      _failed = false;
      _loading = false;
      _wantPlay = widget.autoplay;
      if (_preload) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _load();
        });
      }
    }
  }

  @override
  void dispose() {
    _generation++;
    WidgetsBinding.instance.removeObserver(this);
    _posterStream?.removeListener(_posterListener);
    _controller?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context)!;
    final controller = _controller;
    final ready = controller != null && controller.value.isInitialized;
    final poster = widget.poster;
    if (widget.compact && poster != null) {
      return GestureDetector(
        onTap: widget.onTap,
        child: ColoredBox(
          color: Colors.black,
          child: Stack(
            fit: StackFit.expand,
            children: [
              AppLocalImage(
                key: const ValueKey('feed-video-poster'),
                path: poster,
                width: double.infinity,
                height: double.infinity,
                fit: BoxFit.cover,
                cacheWidth: 700,
              ),
              Center(
                child: _PlayCircle(
                  tooltip: l.feedVideoPlay,
                  onTap: widget.onTap,
                ),
              ),
            ],
          ),
        ),
      );
    }
    if (widget.compact) {
      return GestureDetector(
        onTap: widget.onTap,
        child: ColoredBox(
          color: Colors.black,
          child: Stack(
            fit: StackFit.expand,
            children: [
              if (ready)
                FittedBox(
                  fit: BoxFit.cover,
                  clipBehavior: Clip.hardEdge,
                  child: SizedBox(
                    width: controller.value.size.width,
                    height: controller.value.size.height,
                    child: VideoPlayer(controller),
                  ),
                ),
              Center(
                child: _PlayCircle(
                  tooltip: l.feedVideoPlay,
                  onTap: widget.onTap,
                ),
              ),
              if (ready)
                Positioned(
                  left: 8,
                  bottom: 8,
                  child: _TimeBadge(controller.value.duration),
                ),
            ],
          ),
        ),
      );
    }
    final aspect = ready && controller.value.aspectRatio > 0
        ? controller.value.aspectRatio
        : _posterAspect ?? 16 / 9;
    final onFullscreen = widget.onFullscreen == null ? null : _openFullscreen;
    final body = _failed
        ? Center(
            child: TextButton.icon(
              style: TextButton.styleFrom(foregroundColor: Colors.white),
              onPressed: _play,
              icon: const Icon(Icons.refresh),
              label: Text(l.feedVideoUnavailable),
            ),
          )
        : !ready
        ? Stack(
            fit: StackFit.expand,
            children: [
              if (poster != null)
                AppLocalImage(
                  key: const ValueKey('feed-video-poster'),
                  path: poster,
                  width: double.infinity,
                  height: double.infinity,
                  fit: widget.fill ? BoxFit.cover : BoxFit.contain,
                  cacheWidth: _posterWidth,
                ),
              Center(
                child: _wantPlay
                    ? const CircularProgressIndicator(color: Colors.white)
                    : _PlayCircle(
                        key: const ValueKey('feed-video-play'),
                        tooltip: l.feedVideoPlay,
                        onTap: _play,
                      ),
              ),
              if (onFullscreen != null)
                Positioned(
                  right: 4,
                  bottom: 4,
                  child: _ControlButton(
                    tooltip: l.feedVideoFullscreen,
                    icon: AppIcons.expand,
                    onPressed: onFullscreen,
                  ),
                ),
            ],
          )
        : ValueListenableBuilder<VideoPlayerValue>(
            valueListenable: controller,
            builder: (_, value, _) => _Playing(
              controller: controller,
              value: value,
              play: _play,
              fill: widget.fill,
              onFullscreen: onFullscreen,
            ),
          );
    if (widget.fill) {
      return ColoredBox(
        color: Colors.black,
        child: SizedBox.expand(child: body),
      );
    }
    // Video dọc trong bài không chiếm cả màn: giới hạn theo chiều cao màn hình
    final maxHeight = widget.fullscreen
        ? double.infinity
        : math.min(520.0, MediaQuery.sizeOf(context).height * 0.7);
    return ColoredBox(
      color: Colors.black,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: maxHeight),
        child: AspectRatio(aspectRatio: aspect, child: body),
      ),
    );
  }
}

/// Video đã tải: chạm để dừng / phát, nút phát ở giữa khi dừng (phát lại khi đã
/// hết), thanh điều khiển ở đáy
class _Playing extends StatelessWidget {
  const _Playing({
    required this.controller,
    required this.value,
    required this.play,
    this.fill = false,
    this.onFullscreen,
  });
  final VideoPlayerController controller;
  final VideoPlayerValue value;
  final VoidCallback play;

  /// Phủ kín khung (cắt mép video), các nút vẫn nằm trong khung
  final bool fill;
  final VoidCallback? onFullscreen;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context)!;
    final ended =
        value.duration > Duration.zero && value.position >= value.duration;
    return Stack(
      fit: StackFit.expand,
      children: [
        Semantics(
          button: true,
          label: value.isPlaying ? l.feedVideoPause : l.feedVideoPlay,
          child: GestureDetector(
            onTap: value.isPlaying ? controller.pause : play,
            child: fill && value.size.width > 0 && value.size.height > 0
                ? FittedBox(
                    fit: BoxFit.cover,
                    clipBehavior: Clip.hardEdge,
                    child: SizedBox(
                      width: value.size.width,
                      height: value.size.height,
                      child: VideoPlayer(controller),
                    ),
                  )
                : VideoPlayer(controller),
          ),
        ),
        if (!value.isPlaying)
          Center(
            child: _PlayCircle(
              key: const ValueKey('feed-video-play'),
              tooltip: ended ? l.feedVideoReplay : l.feedVideoPlay,
              icon: ended ? Icons.replay_rounded : Icons.play_arrow_rounded,
              onTap: play,
            ),
          ),
        Positioned(
          left: 0,
          right: 0,
          bottom: 0,
          child: _Controls(
            controller: controller,
            value: value,
            onFullscreen: onFullscreen,
          ),
        ),
      ],
    );
  }
}

/// Thanh điều khiển ở đáy: thanh tua, thời gian đã phát / tổng, tắt tiếng, xem
/// toàn màn hình. Đang kéo thì thời gian chạy theo ngón tay, thả ra mới tua.
class _Controls extends StatefulWidget {
  const _Controls({
    required this.controller,
    required this.value,
    this.onFullscreen,
  });
  final VideoPlayerController controller;
  final VideoPlayerValue value;
  final VoidCallback? onFullscreen;

  @override
  State<_Controls> createState() => _ControlsState();
}

class _ControlsState extends State<_Controls> {
  /// Vị trí đang kéo tới (mili giây); null khi không kéo
  double? _drag;

  Future<void> _seek(double target) async {
    await widget.controller.seekTo(Duration(milliseconds: target.round()));
    // Người xem kéo tiếp trong lúc tua thì giữ vị trí mới
    if (mounted && _drag == target) setState(() => _drag = null);
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context)!;
    final value = widget.value;
    final muted = value.volume == 0;
    final total = value.duration.inMilliseconds.toDouble();
    final position = math.min(
      _drag ?? value.position.inMilliseconds.toDouble(),
      total,
    );
    String time(double ms) => _clock(Duration(milliseconds: ms.round()));
    return DecoratedBox(
      decoration: const BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [Colors.transparent, Colors.black54],
        ),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          SizedBox(
            height: 28,
            child: SliderTheme(
              data: const SliderThemeData(
                trackHeight: 4,
                activeTrackColor: AppColors.primary,
                inactiveTrackColor: Colors.white38,
                thumbColor: AppColors.primary,
                thumbShape: RoundSliderThumbShape(enabledThumbRadius: 7),
                overlayShape: RoundSliderOverlayShape(overlayRadius: 12),
              ),
              child: Semantics(
                label: l.feedVideoSeek,
                child: Slider(
                  key: const ValueKey('feed-video-seek'),
                  max: total > 0 ? total : 1,
                  value: position,
                  semanticFormatterCallback: time,
                  onChanged: total > 0
                      ? (target) => setState(() => _drag = target)
                      : null,
                  onChangeEnd: _seek,
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 0, 4, 4),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    '${time(position)} / ${time(total)}',
                    maxLines: 1,
                    style: const TextStyle(
                      color: Colors.white,
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      fontFeatures: [FontFeature.tabularFigures()],
                    ),
                  ),
                ),
                _ControlButton(
                  tooltip: muted ? l.feedVideoUnmute : l.feedVideoMute,
                  icon: muted ? Icons.volume_off : Icons.volume_up,
                  onPressed: () => widget.controller.setVolume(muted ? 1 : 0),
                ),
                if (widget.onFullscreen != null)
                  _ControlButton(
                    tooltip: l.feedVideoFullscreen,
                    icon: AppIcons.expand,
                    onPressed: widget.onFullscreen,
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// Nút nhỏ trên thanh điều khiển video
class _ControlButton extends StatelessWidget {
  const _ControlButton({
    required this.tooltip,
    required this.icon,
    required this.onPressed,
  });
  final String tooltip;
  final IconData icon;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: tooltip,
    style: IconButton.styleFrom(
      backgroundColor: Colors.black45,
      foregroundColor: Colors.white,
      minimumSize: const Size(34, 34),
      padding: EdgeInsets.zero,
    ),
    iconSize: 19,
    onPressed: onPressed,
    icon: Icon(icon),
  );
}

/// Nút phát tròn mờ ở giữa video
class _PlayCircle extends StatelessWidget {
  const _PlayCircle({
    super.key,
    required this.tooltip,
    this.icon = Icons.play_arrow_rounded,
    this.onTap,
  });
  final String tooltip;
  final IconData icon;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: tooltip,
    child: Material(
      color: Colors.black54,
      shape: const CircleBorder(
        side: BorderSide(color: Colors.white70, width: 2),
      ),
      child: InkWell(
        customBorder: const CircleBorder(),
        onTap: onTap,
        child: SizedBox(
          width: 60,
          height: 60,
          child: Icon(icon, color: Colors.white, size: 38),
        ),
      ),
    ),
  );
}

/// Thời gian dạng 0:42
String _clock(Duration duration) {
  final seconds = (duration.inMilliseconds + 500) ~/ 1000;
  return '${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}';
}

/// Thời lượng trên ô video trong lưới
class _TimeBadge extends StatelessWidget {
  const _TimeBadge(this.duration);
  final Duration duration;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: Colors.black54,
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text(
        _clock(duration),
        style: const TextStyle(
          color: Colors.white,
          fontSize: 11,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }
}
