package com.alex.flashcards.progress;

import java.util.Map;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/progress")
public class ProgressController {

	/**
	 * Far more decks, and kinds of run to a deck, than there will ever be. Not a guard against
	 * anybody - only against a confused client turning a stray request into a file that fills
	 * the disk.
	 */
	private static final int MAX_DECKS = 5_000;

	private static final int MAX_KINDS = 32;

	private final ProgressService progressService;

	public ProgressController(ProgressService progressService) {
		this.progressService = progressService;
	}

	@GetMapping
	public Map<String, Map<String, Long>> passes() {
		return progressService.all();
	}

	/**
	 * Takes every run one device knows of and answers with the merged set, which is what
	 * that device should then show. Sending the whole set each time means a request that never
	 * arrives costs nothing - the next one carries the same news.
	 */
	@PostMapping
	public ResponseEntity<Map<String, Map<String, Long>>> sync(
			@RequestBody(required = false) Map<String, Map<String, Long>> passes) {
		if (passes == null || passes.isEmpty()) {
			return ResponseEntity.ok(progressService.all());
		}
		boolean oversized = passes.size() > MAX_DECKS
				|| passes.values().stream().anyMatch(runs -> runs != null && runs.size() > MAX_KINDS);
		if (oversized) {
			return ResponseEntity.status(413).build();
		}
		return ResponseEntity.ok(progressService.merge(passes));
	}

}
