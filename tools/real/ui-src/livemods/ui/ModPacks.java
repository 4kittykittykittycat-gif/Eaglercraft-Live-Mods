package livemods.ui;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.util.Base64;
import java.util.HashSet;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.TreeMap;
import net.minecraft.client.Minecraft;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.Identifier;
import net.minecraft.server.packs.AbstractPackResources;
import net.minecraft.server.packs.PackLocationInfo;
import net.minecraft.server.packs.PackResources;
import net.minecraft.server.packs.PackSelectionConfig;
import net.minecraft.server.packs.PackType;
import net.minecraft.server.packs.repository.Pack;
import net.minecraft.server.packs.repository.PackRepository;
import net.minecraft.server.packs.repository.PackSource;
import net.minecraft.server.packs.resources.IoSupplier;

/**
 * Mods' built-in resource packs (a jar's resourcepacks/<name>/ folder, what Fabric's registerBuiltinPack
 * points at): one pack each in the client's Resource Packs screen, off until the player picks it, like a
 * pack in the resourcepacks folder. Files come from the page (nothing is written to disk).
 */
public final class ModPacks extends AbstractPackResources {
  private static int offered;
  private final int index;

  private ModPacks(PackLocationInfo location, int index) {
    super(location);
    this.index = index;
  }

  /**
   * Java hook, PackRepository.discoverAvailable RETURN: the client's available packs get the mods'
   * packs. The integrated server's repository is left alone (same slot check as ModResources).
   */
  public static Map<String, Pack> addTo(PackRepository repo, Map<String, Pack> found) {
    Minecraft mc = Minecraft.getInstance();
    if (mc == null || repo != mc.getResourcePackRepository()) return found;
    int n = Js.packCount();
    Map<String, Pack> out = new TreeMap<>(found);
    int added = 0;
    for (int i = 0; i < n; i++) {
      String id = Js.packId(i);
      if (id.isEmpty() || out.containsKey(id)) continue;
      final int idx = i;
      PackLocationInfo loc = new PackLocationInfo(id, Component.literal(Js.packTitle(i)), PackSource.BUILT_IN, Optional.empty());
      Pack.ResourcesSupplier supplier = new Pack.ResourcesSupplier() {
        @Override
        public PackResources openPrimary(PackLocationInfo location) {
          return new ModPacks(location, idx);
        }

        @Override
        public PackResources openFull(PackLocationInfo location, Pack.Metadata metadata) {
          return new ModPacks(location, idx);
        }
      };
      // Not required, not fixed, added at the top when chosen: a normal pack the player picks.
      Pack pack = Pack.readMetaAndCreate(loc, supplier, PackType.CLIENT_RESOURCES, new PackSelectionConfig(false, Pack.Position.TOP, false));
      if (pack == null) continue; // no readable pack.mcmeta: the game couldn't list it
      out.put(id, pack);
      added++;
    }
    offered = added;
    return out;
  }

  /** Tests: the page asks how many mod packs the game's list offers right now. */
  static void register() {
    Js.registerPacksOffered(() -> offered);
  }

  private IoSupplier<InputStream> open(String path) {
    final int idx = index;
    return () -> new ByteArrayInputStream(Base64.getDecoder().decode(Js.packBase64(idx, path)));
  }

  @Override
  public IoSupplier<InputStream> getRootResource(String... path) {
    String p = String.join("/", path);
    return Js.packHas(index, p) ? open(p) : null;
  }

  @Override
  public IoSupplier<InputStream> getResource(PackType type, Identifier id) {
    if (type != PackType.CLIENT_RESOURCES) return null;
    String path = "assets/" + id.getNamespace() + "/" + id.getPath();
    return Js.packHas(index, path) ? open(path) : null;
  }

  @Override
  public void listResources(PackType type, String namespace, String prefix, PackResources.ResourceOutput output) {
    if (type != PackType.CLIENT_RESOURCES) return;
    String base = "assets/" + namespace + "/";
    String dir = base + prefix + "/";
    int n = Js.packFileCount(index);
    for (int j = 0; j < n; j++) {
      String path = Js.packFile(index, j);
      if (!path.startsWith(dir)) continue;
      Identifier id = Identifier.tryBuild(namespace, path.substring(base.length()));
      if (id != null) output.accept(id, open(path));
    }
  }

  @Override
  public Set<String> getNamespaces(PackType type) {
    Set<String> out = new HashSet<>();
    if (type != PackType.CLIENT_RESOURCES) return out;
    int n = Js.packFileCount(index);
    for (int j = 0; j < n; j++) {
      String p = Js.packFile(index, j);
      int slash = p.indexOf('/', 7);
      if (p.startsWith("assets/") && slash > 7) out.add(p.substring(7, slash));
    }
    return out;
  }

  @Override
  public void close() {}
}
