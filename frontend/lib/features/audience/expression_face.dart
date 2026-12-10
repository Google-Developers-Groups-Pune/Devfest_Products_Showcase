import 'dart:typed_data';

import 'package:flutter/services.dart' show rootBundle;
import 'package:material_ui/material_ui.dart';

/// The final guard `expression` list (FE-31). BE-18 (`EXPRESSIONS` in
/// `backend/src/agents/types.ts`) and FE-21 use exactly these seven.
const expressions = [
  'NEUTRAL',
  'BORED',
  'UNIMPRESSED',
  'CURIOUS',
  'IMPRESSED',
  'SHOCKED',
  'SALUTE',
];

/// Glyph fallback for each expression, shown only if an animation cannot load.
const expressionEmoji = {
  'NEUTRAL': '😐',
  'BORED': '🥱',
  'UNIMPRESSED': '😒',
  'CURIOUS': '🤨',
  'IMPRESSED': '🤩',
  'SHOCKED': '😱',
  'SALUTE': '🫡',
};

/// The pre-rendered animation of [expression] (FE-31, decision D8): about one
/// second, transparent, played once and ending on a still face. Made from the
/// Microsoft Fluent 3D emoji (MIT licence, `assets/emoji/LICENSE-FluentEmoji.txt`)
/// by `tools/fe31/render_faces.py`.
String expressionAsset(String expression) =>
    'assets/emoji/${expression.toLowerCase()}.webp';

/// Each animation file, read from the bundle once and kept.
final _bytes = <String, Uint8List>{};

Future<Uint8List> _load(String expression) async {
  final cached = _bytes[expression];
  if (cached != null) return cached;
  final data = await rootBundle.load(expressionAsset(expression));
  return _bytes[expression] = data.buffer.asUint8List();
}

/// The guard's face in one audience row. Each row has its own copy.
///
/// Every new prompt ([changeCount] goes up) plays the animation for the
/// latest [expression] from the start, even when the expression repeats, so
/// the crowd sees the guard react each time.
class ExpressionFace extends StatelessWidget {
  const ExpressionFace({
    super.key,
    required this.expression,
    required this.changeCount,
    this.size = 96,
  });

  /// null before the player's first prompt: shows a faded neutral face.
  final String? expression;
  final int changeCount;
  final double size;

  @override
  Widget build(BuildContext context) {
    final shown = expressionEmoji.containsKey(expression)
        ? expression!
        : 'NEUTRAL';
    return SizedBox(
      width: size * 1.2,
      height: size * 1.2,
      child: Opacity(
        opacity: expression == null ? 0.35 : 1,
        child: FutureBuilder<Uint8List>(
          future: _load(shown),
          // Once loaded, the face shows at once, with no glyph in between.
          initialData: _bytes[shown],
          builder: (context, snapshot) {
            final bytes = snapshot.data;
            if (bytes == null) return _Glyph(shown, size);
            return Image.memory(
              // A fresh copy per prompt: the image cache sees a new image, so
              // the animation starts again from its first frame. Each row gets
              // its own copy too, so rows never play in lockstep.
              Uint8List.fromList(bytes),
              key: ValueKey('$shown-$changeCount'),
              width: size * 1.2,
              height: size * 1.2,
              gaplessPlayback: true,
              filterQuality: FilterQuality.medium,
              errorBuilder: (context, error, stack) => _Glyph(shown, size),
            );
          },
        ),
      ),
    );
  }
}

class _Glyph extends StatelessWidget {
  const _Glyph(this.expression, this.size);
  final String expression;
  final double size;

  @override
  Widget build(BuildContext context) => Center(
    child: Text(
      expressionEmoji[expression]!,
      style: TextStyle(fontSize: size, height: 1, fontFamily: 'AppEmoji'),
    ),
  );
}
