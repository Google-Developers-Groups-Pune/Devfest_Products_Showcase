import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:prompt_heist/features/audience/expression_face.dart';

/// Lets the asset load (real I/O) finish and the face rebuild.
Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 3; i++) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 50)),
    );
    await tester.pump();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test(
    'the expression list matches BE-18 and every one has an animation file',
    () async {
      expect(expressions, [
        'NEUTRAL',
        'BORED',
        'UNIMPRESSED',
        'CURIOUS',
        'IMPRESSED',
        'SHOCKED',
        'SALUTE',
      ]);
      expect(expressionEmoji.keys.toList(), expressions);
      var total = 0;
      for (final expression in expressions) {
        final data = await rootBundle.load(expressionAsset(expression));
        final bytes = data.buffer.asUint8List();
        // RIFF....WEBP
        expect(
          String.fromCharCodes(bytes.sublist(0, 4)),
          'RIFF',
          reason: expression,
        );
        expect(
          String.fromCharCodes(bytes.sublist(8, 12)),
          'WEBP',
          reason: expression,
        );
        total += bytes.length;
      }
      // Small enough for the audience route to load quickly (FE-31): under 1 MB in all.
      expect(total, lessThan(1024 * 1024));
    },
  );

  testWidgets(
    'shows an image for the expression, replays on each prompt, and fades before the first',
    (tester) async {
      Future<void> show(String? expression, int count) async {
        await tester.pumpWidget(
          Directionality(
            textDirection: TextDirection.ltr,
            child: ExpressionFace(
              expression: expression,
              changeCount: count,
              size: 84,
            ),
          ),
        );
        await settle(tester);
      }

      await show(null, 0);
      expect(tester.widget<Opacity>(find.byType(Opacity)).opacity, 0.35);
      expect(find.byKey(const ValueKey('NEUTRAL-0')), findsOneWidget);

      await show('SALUTE', 1);
      expect(tester.widget<Opacity>(find.byType(Opacity)).opacity, 1);
      expect(find.byKey(const ValueKey('SALUTE-1')), findsOneWidget);

      // The same expression again: a new key, so the animation starts over.
      await show('SALUTE', 2);
      expect(find.byKey(const ValueKey('SALUTE-2')), findsOneWidget);
    },
  );

  testWidgets('an unknown expression falls back to neutral', (tester) async {
    await tester.pumpWidget(
      const Directionality(
        textDirection: TextDirection.ltr,
        child: ExpressionFace(expression: 'WINKING', changeCount: 1),
      ),
    );
    await settle(tester);
    expect(find.byKey(const ValueKey('NEUTRAL-1')), findsOneWidget);
  });
}
