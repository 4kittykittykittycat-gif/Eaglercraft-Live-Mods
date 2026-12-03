package com.example.loader;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.FileReader;
import java.io.FileWriter;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.List;
import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.loader.api.FabricLoader;
import net.fabricmc.loader.api.ModContainer;
import net.fabricmc.loader.api.entrypoint.EntrypointContainer;
import net.fabricmc.loader.api.metadata.Person;

public class LoaderMod implements ClientModInitializer {
  @Override
  public void onInitializeClient() {
    FabricLoader loader = FabricLoader.getInstance();
    String meta = loader.getModContainer("loadermod").map(c -> c.getMetadata().getName() + " " + c.getMetadata().getVersion().getFriendlyString()).orElse("?");
    StringBuilder authors = new StringBuilder();
    for (Person p : loader.getModContainer("loadermod").get().getMetadata().getAuthors()) authors.append(p.getName()).append(';');
    System.out.println("[loader] meta: " + meta + " by " + authors + " missing=" + loader.getModContainer("nope").isPresent());
    System.out.println("[loader] deplib loaded: " + loader.isModLoaded("deplib") + ", mods: " + loader.getAllMods().size());
    for (EntrypointContainer<Plugin> ep : loader.getEntrypointContainers("loadermod", Plugin.class)) {
      System.out.println("[loader] entrypoint from " + ep.getProvider().getMetadata().getId() + ": " + ep.getEntrypoint().hello());
    }

    // A JSON config in the config folder: written on first start, read and bumped afterwards.
    Path cfg = loader.getConfigDir().resolve("loadermod.json");
    try {
      int starts = 1;
      if (Files.exists(cfg)) {
        String text = Files.readString(cfg);
        starts = Integer.parseInt(text.replaceAll("[^0-9]", "")) + 1;
      }
      Files.writeString(cfg, "{\"starts\": " + starts + "}");
      System.out.println("[loader] config " + cfg + " starts=" + starts);
      org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger(LoaderMod.class);
      log.info("config has {} start(s) in {}", starts, cfg.getFileName());
      log.debug("hidden");
      log.warn("careful", new IllegalStateException("boom"));
      org.apache.logging.log4j.LogManager.getLogger().warn("warned {} {}", 1, "x");
    } catch (IOException e) {
      System.out.println("[loader] config failed: " + e.getMessage());
    }

    // java.io style, with a sub-folder.
    File notes = new File(loader.getConfigDirectory(), "loadermod/notes.txt");
    notes.getParentFile().mkdirs();
    try (BufferedWriter w = new BufferedWriter(new FileWriter(notes))) {
      w.write("first");
      w.newLine();
      w.write("second");
    } catch (IOException e) {
      System.out.println("[loader] write failed: " + e.getMessage());
    }
    try (BufferedReader r = new BufferedReader(new FileReader(notes))) {
      String line;
      StringBuilder sb = new StringBuilder();
      while ((line = r.readLine()) != null) sb.append(line).append('|');
      System.out.println("[loader] notes: " + sb + " exists=" + notes.exists() + " dir=" + notes.getParentFile().isDirectory());
    } catch (IOException e) {
      System.out.println("[loader] read failed: " + e.getMessage());
    }

    // Paths can't leave the mod storage, and missing files are ordinary Java exceptions.
    Path out = Paths.get("../../../etc/passwd");
    System.out.println("[loader] escape: " + out.toAbsolutePath() + " exists=" + Files.exists(out));
    try {
      Files.readAllLines(loader.getConfigDir().resolve("missing.txt"));
    } catch (NoSuchFileException e) {
      System.out.println("[loader] missing file: NoSuchFileException");
    } catch (IOException e) {
      System.out.println("[loader] missing file: IOException");
    }
  }
}
